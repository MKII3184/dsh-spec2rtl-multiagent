# Báo Cáo Tích Hợp Hệ Thống, Hiệu Đính Sai Lệch Nhóm & Lộ Trình Thực Chiến (`dsh-spec2rtl-multiagent`)

> **Mục tiêu tài liệu:** Tổng hợp toàn bộ quá trình ghép nối các mảng nghiên cứu của 5 luồng công việc trong nhóm thành một hệ thống **Custom DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.5`)** chạy được thật cho bài toán **Spec2RTL Dual-Mode (`hls_cpp` & `native_sv`)**, ghi nhận trung thực các điểm sai lệch đã phải sửa khi chạm mã nguồn thật của `dsh`, phạm vi đã kiểm chứng, và các nút thắt còn thiếu trước khi đem chạy trên đặc tả công nghiệp dài nhiều chục trang.

---

## 1. Phân Công & Đóng Góp Của Các Thành Viên / Nhóm

| Mảng phụ trách | Phụ trách | Tài liệu / Mã nguồn đầu vào |
|---|---|---|
| **Tìm hiểu tổng thể DSH & Checkpoint** | **Quân** | `CHECKPOINT_DSH_SPEC2RTL.md`, `DSH_Harness_Presentation_v3.pptx` |
| **Workflow & Multi-Agent** | **Duy Trường & Nga** | `bao_cao_workflow_spec2rtl_dsh.md`, kiến trúc Hybrid Multi-Agent + DAG |
| **RAG, VCD & Guardrails** | **Thảo** | `verilog-rag/rag/{MASTER_SYSTEM_SPEC,STEP_1..5,SUBAGENT_1..3}.md` |
| **Skills** | **Bích** | `readable-verilog-hls-skills/{SKILL,01..04/SKILL}.md` |
| **Hook System & Tích hợp Runtime** | **Minh** | [spec2rtl-dsh-hooks/](../spec2rtl-dsh-hooks/README.md) & [Báo cáo kỹ thuật bộ Hook](./HOOK_SYSTEM_TECHNICAL_REPORT.md) |

---

## 2. Chi Tiết Nội Dung Đã Dùng & Các Sai Lệch Đã Sửa Theo Từng Mảng

### 2.1. Tổng thể DeepSeek Harness & Checkpoint — **Quân**

* **Nội dung giá trị đã kế thừa vào sản phẩm cuối:**
  * Triết lý lõi **Cordis** (*"Everything is a Plugin"*), mô hình **Three-Role Seam Pattern**, 3 điểm móc vòng đời turn/step (`agent/pre-step`, `tools/pre-execute -> guard -> post-execute`, `agent/turn-stopping`) và cơ chế kết hợp `workflow-ptc` + `tool-ralph` + `subagent (spawn)` + `dsh-agent-preset`.
  * Nguyên tắc kiến trúc **Ponytail + Clean Boundary**: Toàn bộ logic nghiệp vụ Spec2RTL, parser VCD, cầu nối RAG và DAG scheduler được giữ thuần JavaScript trong `spec2rtl-dsh-hooks/lib/` (không import `dsh`/`cordis`), còn `spec2rtl-dsh-hooks/native-plugin/` chỉ là adapter mỏng gắn vào Cordis seams.
  * Quyết định chiến lược **Dual-Mode** (`hls_cpp` kế thừa bài báo + `native_sv` viết SystemVerilog trực tiếp) và **Monotonic Guard** (`ctx.tools.guard()`).
* **Các điểm sai lệch / giới hạn API thực tế trên `@deepseek-ai/dsh@0.2.2-rc.5` đã phát hiện & sửa:**
  1. **Cập nhật Pinned Contract giữa chừng trong cùng 1 turn (`section` vs `context`):** Tài liệu checkpoint đề xuất dùng `ctx.systemPrompt.section()` cho `Pinned Contract` động. Khi kiểm tra trực tiếp `@deepseek-ai/dsh-system-prompt@0.2.2-rc.5`, `section()` chỉ evaluate lúc `assemble()` đầu lượt (và được giữ bất biến khi gọi `refreshContext()` để bảo vệ KV-cache `system`). Do đó, nếu `.spec2rtl/info_dictionary.json` vừa được sinh ở Step 0, Step 1 ngay sau đó sẽ **không** thấy được contract nếu dùng `section()`.
     * **Cách đã sửa:** Giữ chỉ dẫn vai trò tĩnh của preset bằng `systemPrompt.section()`, còn hợp đồng động `<spec2rtl_pinned_contract>` được đăng ký qua **`systemPrompt.context({ name: 'spec2rtl:contract', order: 190, required: true, interpolate: false })`** trong [native-plugin/index.mjs](../spec2rtl-dsh-hooks/native-plugin/index.mjs) — vừa giữ nguyên prefix KV-cache của `system`, vừa tự refresh trên **mọi LLM step** và tái dựng khi compaction.
  2. **Thứ tự khởi động Cordis khi `inject = []`:** Plugin tùy chọn khai báo `export const inject = []` có thể chạy `apply(ctx)` trước khi `tools` hoặc `systemPrompt` mount xong. Gọi `ctx.get(...)` một lần lúc init sẽ trượt. Đã sửa sang lazy optional injection bằng `ctx.inject(['tools'], ...)` và `ctx.inject(['systemPrompt'], ...)`.
  3. **Quy tắc chống rò rỉ Service (`leakedServices`) trong `dsh-agent-preset-registry`:** Preset plugin ([native-plugin/role-preset.mjs](../spec2rtl-dsh-hooks/native-plugin/role-preset.mjs)) chỉ được phép làm Consumer gọi `ctx.systemPrompt.section()`, không được nạp Service provider (như `dsh-system-prompt`) vào phạm vi preset.
  4. **Chuẩn hóa tên artifact & công cụ theo code thật:** Tài liệu định hướng gọi `rtl-core/`, `.rtl-harness/dictionary.json`, `tool-ask-user`, `dsh plugin add`; bản tích hợp chuẩn hóa thống nhất theo hệ sinh thái hook tại `.spec2rtl/info_dictionary.json`, `lib/` + `native-plugin/` và overlay `--patch cordis.multiagent.patch.yml`.

---

### 2.2. Workflow & Multi-Agent — **Duy Trường & Nga**

* **Nội dung giá trị đã kế thừa vào sản phẩm cuối:**
  * Chuyển đồ thị thực thi `Sub-Func` từ tuần tự cứng sang **DAG Execution Waves** dựa trên danh sách phụ thuộc `calls` và phân bậc độ phức tạp `complexity` (`computeExecutionWaves()`, `getReadySubfunctions()` trong `spec2rtl-engine.mjs`).
  * Cơ chế **Contract Lock**: Khi `plan.json` và `info_dictionary.json` đã hợp lệ ở Stage 1, `contract_locked` được bật để cấm sửa giao diện hàm con khi đang ở Stage 2 Coding trừ khi chủ động quay lui Reflection Choice 1.
  * Phân vai đa tác tử theo năng lực & cho phép chọn model (`modelSelection: true`, `modelDiscovery: true`): `spec2rtl-orchestrator`, `spec-architect`, `pseudo-coder`, `python-coder`, `coder-workhorse`, `cross-auditor` trong `cordis.multiagent.patch.yml`.
  * Cơ chế **Cross-Audit** (`cross_audit_recommended`): Tự bật cảnh báo và gợi ý điều phối `cross-auditor` khi một sub-function lỗi $\ge 2$ lần liên tiếp để tránh *Self-Reflection Blindness*.
* **Các điểm sai lệch / rủi ro cần hiệu chỉnh khi lắp vào DSH thật:**
  1. **Tránh thả lỏng `agent-team` tự do:** Mô hình ngang hàng tự nhắn tin (`send_message`) hoàn toàn dễ bị đi lòng vòng hoặc nhảy cóc qua bước Python Golden Oracle. Bản triển khai kết hợp Role Presets với `ctx.tools.restrict()` + `tools/pre-execute` / `tools.guard()` + `@deepseek-ai/dsh-tool-ralph` (`maxRounds: 64`) để khóa kỷ luật pha ở mức runtime thay vì chỉ dặn qua prompt.
  2. **Tương thích ngược `plan.json`:** `validatePlanFile()` và `normalizePlanSubfunctions()` hỗ trợ cả format mảng chuỗi đơn giản `["SubBytes", ...]` lẫn format object DAG `{ name, calls, complexity, target_flow }` để không làm gãy các kịch bản đơn giản và test cũ.

---

### 2.3. RAG, VCD & Guardrails — **Thảo**

* **Nội dung giá trị đã kế thừa vào sản phẩm cuối:**
  * Sơ đồ 5 điểm can thiệp (`agent/pre-step`, `tools/pre-execute`, `tools/post-execute`, `agent/turn-stopping`) gắn chặt mục tiêu không nhồi context.
  * Nguyên tắc RAG có kỷ luật: chỉ chèn tối đa **$K \le 2$ mẫu** `<reference_hardware_pattern>`, bắt buộc có **hard timeout** ($\le 1.2\text{s}$ / $2.0\text{s}$) để lỗi retriever không làm treo phiên agent.
  * Nguyên tắc **VCD Delta Inspector**: đọc file `.vcd` IEEE 1364 ngoài context và chỉ cắt bảng thay đổi tín hiệu quanh chu kỳ lỗi đầu tiên $T_{\text{fail}}$ (`[T_fail - before .. T_fail + after]`) thay vì dán waveform thô.
  * Tiêu chuẩn đóng băng cho `native_sv` (Lint + Sim + Synth + Interface match) và Monotonic Guard.
* **Các điểm sai lệch / thiếu sót kỹ thuật đã phát hiện & sửa:**
  1. **Code mẫu TypeScript trong `STEP_2` và `STEP_5` không khớp API thật của `dsh@0.2.2-rc.5`:**
     * Giả mã viết `session.lastUserMessage`, `session.state.get/set(...)`, `session.injectSystemNotice(...)`, `session.appendAssistantMessage(...)` — các API này **không tồn tại** trên event payload của Cordis `dsh@0.2.2-rc.5`. Bản thật dùng `{ agent, messages, signal }`, lưu state bền vững ở `.spec2rtl/state.json`, nối message vào `{ ...downstream, messages: [...downstream.messages, ...injected] }` ở `agent/pre-step` (hoặc gọi `agent.inject(...)`) kèm `id: randomUUID()` và `source: { kind: 'spec2rtl-workflow' }`.
     * Giả mã `agent/turn-stopping` viết `return false` để chặn dừng. Thực tế `dsh` dùng **`agent.steer(...)`** đẩy tin nhắn điều hướng vào inbox của agent và kết hợp trần `max_stop_blocks` / `max_auto_retries` để chuyển sang Choice 4 (hỏi kỹ sư), tránh vòng lặp vô hạn khi thiếu công cụ EDA trên máy.
  2. **Thiếu mã nguồn & dữ liệu thực thi:** Bộ tài liệu `verilog-rag` mới dừng ở đặc tả `.md` (và bản sao `CHECKPOINT_DSH_SPEC2RTL.md`), chưa có module retriever hay tập dữ liệu Verilog đi kèm. Đã viết mới hoàn chỉnh [rag-bridge.mjs](../spec2rtl-dsh-hooks/lib/rag-bridge.mjs) (hỗ trợ `SPEC2RTL_RAG_URL` HTTP, `SPEC2RTL_RAG_CMD` CLI và local BM25 fallback đọc `.spec2rtl/rag_corpus/`) và [vcd-inspector.mjs](../spec2rtl-dsh-hooks/lib/vcd-inspector.mjs).
  3. **Đồng bộ tên file & cơ chế:** Thống nhất `dictionary.json` $\rightarrow$ `.spec2rtl/info_dictionary.json`, `rtl_frozen` $\rightarrow$ trạng thái `contract_locked` & Dual-Mode gate, và `systemPrompt.section` $\rightarrow$ `systemPrompt.context`.

---

### 2.4. Skills System — **Bích**

* **Nội dung giá trị đã kế thừa vào sản phẩm cuối:**
  * Cấu trúc **Progressive Disclosure**: 1 root orchestrator `SKILL.md` định tuyến 4 sub-skills theo từng giai đoạn, tránh nạp thừa hướng dẫn.
  * Phân tier `complexity` (`simple` | `complex` | `parameterized`), quy tắc **KV-Cache** (không sửa System Prompt giữa chừng, nối lỗi gọn vào user/tool feedback), *Structured Error Extraction*, và giới hạn lặp (`max_local_retries` / `max_backtracks`).
  * Yêu cầu kiểm chứng dựa trên bằng chứng tool thực tế (*Evidence First*), không tự tin vào LLM self-assessment.
* **Các điểm sai lệch so với bài báo gốc & harness đã sửa trong [SKILL.md](../.dsh/skills/spec2rtl-verilog-hls/SKILL.md):**
  1. **Đảo thứ tự Phase 3 và Phase 4:** Bộ skill ban đầu đặt `03-code-optimization-conversion` trước `04-adaptive-reflection`, ngược với bài báo `Spec2RTL-Agent` và Hook Engine (nơi Reflection là Stage 3 phục vụ xử lý lỗi trong quá trình Coding trước khi sang Stage 4 Optimization & Conversion). Đã chuẩn hóa lại thành **`03-adaptive-reflection` (Stage 3)** và **`04-code-optimization-conversion` (Stage 4)**.
  2. **Tên artifact & script ngoài không tồn tại trong harness:** Skill gốc tham chiếu `artifacts/phase1/spec.json`, `subfuncs_plan.json`, `lessons_learned.json` và lệnh `python -m scripts.python.validation.generated_deliverable_gate` (không tồn tại trong DSH). Đã đổi toàn bộ sang đường dẫn thật của engine: `.spec2rtl/summaries.md`, `.spec2rtl/plan.json`, `.spec2rtl/info_dictionary.json`, `.spec2rtl/prompt_lessons.json`.
  3. **Model & Compiler cứng:** Skill gốc gắn cứng `deepseek-reasoner` / `deepseek-chat` và chỉ nhắc `clang++`; đã chỉnh tương thích DSH preset routing (`modelSelection: true`) + hỗ trợ `g++`/`clang++` trên Windows (`cpp_diff_test`), đồng thời bổ sung quy trình nhánh **`native_sv`** song song `hls_cpp`.

---

### 2.5. Hook System & Native Integration — **Minh**

* **Nội dung giá trị đã kế thừa vào sản phẩm cuối:**
  * Toàn bộ máy trạng thái `.spec2rtl/state.json`, schema validation theo Hình 4 bài báo, Gates A–E, Prompt Optimizer 5 nhóm lỗi, Downstream Invalidation, CLI `spec2rtl-cli.mjs`, và 2 chế độ bridge (`hooks.json` & `native-plugin/index.mjs`).
* **Các lỗi tương thích thực tế với `dsh@0.2.2-rc.5` đã sửa trong quá trình đưa lên chạy thật:**
  1. Căn chỉnh version `@deepseek-ai/dsh-hooks-claude-code` & `@deepseek-ai/dsh-hook-protocol` về `0.2.2-rc.5` (khắc phục lỗi tự disable `0.0.1-rc.5` từ npm `latest`).
  2. Khắc phục lỗi Format v4 (`source.kind: 'spec2rtl-workflow'`) và cấp `randomUUID()` cho mọi message inject vào `ReactLoopInbox`.
  3. Tách rõ `cpp_compile` vs `cpp_build_test`, sửa regex `\b` sau `g++`/`clang++`, chặn đánh dấu pass nhầm với `pip install pytest` hay `cmake --build`, bỏ chặn nhầm `str_replace_editor (view)`, tránh va chạm tên con (`Sub` vs `SubBytes`).
  4. Mở rộng từ single-agent HLS sang **Dual-Mode (`hls_cpp`/`native_sv`/`dual`) + Wave DAG + Role Guards (đồng bộ tên preset `coder-workhorse` và `spec2rtl-orchestrator` giữa `cordis.multiagent.patch.yml`, `KNOWN_ROLES`, `resolveAgentRole` via `composedPreset()`, và `checkRoleAccess()`) + 8 Custom EDA Tools ([eda-tools.mjs](../spec2rtl-dsh-hooks/native-plugin/eda-tools.mjs)) + Pinned `systemPrompt.context`**.
  5. Khắc phục lỗi kích hoạt preset & portability: sửa sai scope `@deepseek-harness/dsh-agent-preset` $\rightarrow$ `@deepseek-ai/dsh-agent-preset` cho 2 preset `pseudo-coder` và `python-coder` trong [cordis.multiagent.patch.yml](../spec2rtl-dsh-hooks/cordis.multiagent.patch.yml) (kèm assertion trong `test-dsh-headless-e2e.mjs` bắt buộc đủ 6 preset & 0 cảnh báo `did not activate`); sửa nháy kép `\"${CLAUDE_PLUGIN_ROOT}/...\"` sang nháy đơn `'${CLAUDE_PLUGIN_ROOT}/...'` trong [hooks.json](../spec2rtl-dsh-hooks/hooks.json) để `dsh-pwsh-sandbox` không cắt đường dẫn có dấu cách; sửa [configure-paths.mjs](../scripts/configure-paths.mjs) và bổ sung fallback `DSH_ROOT` + `createRequire` trong [eda-tools.mjs](../spec2rtl-dsh-hooks/native-plugin/eda-tools.mjs) / [role-preset.mjs](../spec2rtl-dsh-hooks/native-plugin/role-preset.mjs).

Chi tiết kiến trúc & kiểm thử gốc của hệ thống hook được ghi nhận thêm trong [HOOK_SYSTEM_TECHNICAL_REPORT.md](./HOOK_SYSTEM_TECHNICAL_REPORT.md).

---

## 3. Phạm Vi Đã Kiểm Chứng vs Chưa Kiểm Chứng

| Hạng mục | Đã kiểm chứng thực sự | Chưa kiểm chứng thực tế |
|---|---|---|
| **Core Engine, VCD parser, RAG bridge, CLI, AES 6-subfunc simulation** | Chạy qua `node --test` (19/19 pass) với `python -m unittest` và `g++` thật trên máy | Chạy trên bộ spec PDF 30–60 trang thực tế |
| **Native Cordis Plugin, EDA tools, Hooks Bridge (`0.2.2-rc.5`)** | Chạy thật trong Cordis `AgentLoop` + `ToolRuntime` + `test-dsh-cordis.mjs` | Kết nối với **DeepSeek API thật** để đo Pass@k, token và hành vi model |
| **DSH Headless CLI & Multi-Agent Overlay** | Chạy `dsh.cmd headless` thật (Scenarios A, B, C) với Mock SSE Server (`tools=35`, KV-cache `system` tĩnh, `spec2rtl_pinned_contract`, 0 cảnh báo plugin và đủ 6 preset trong schema `subagent`) | Chạy **OSS EDA RTL tools** (`verilator`, `iverilog`, `yosys`) thật vì chưa cài trên máy |

---

## 4. Những Điểm Cần Cải Thiện Trước Khi Đem Chạy Thực Tế

Nếu mục tiêu tiếp theo là đưa **1 tài liệu đặc tả phần cứng dài vài chục trang (gồm ảnh, công thức toán, hình vẽ sơ đồ khối, giản đồ xung timing)** vào để sinh Verilog độ chính xác cao, cần hoàn thiện **5 nâng cấp bắt buộc** sau:

1. **Xây dựng Stage 0 — Multimodal Spec Ingestion (Bắt buộc với PDF đa phương tiện):**
   * Hiện tại `dsh` chưa có pipeline tự crop từng trang PDF có timing diagram / block diagram / công thức thành cấu trúc chuẩn (bảng thanh ghi, độ rộng bit, latency từng chu kỳ, state transition table).
   * **Giải pháp:** Tách riêng một pre-processor (dùng VLM như Gemini / Qwen-VL / Docling + Vision) chuyển PDF từng chương thành Markdown sạch + mô tả chính xác mọi hình vẽ/công thức/giản đồ xung thành JSON/bảng trước khi giao cho `spec-architect`.
2. **Cài đặt EDA RTL Toolchain thật (`verilator`, `iverilog`/`vvp`, `yosys`):**
   * Python & `g++` chỉ kiểm chứng logic toán học, không bắt được inferred latch, lệch cycle handshake `valid/ready`, reset polarity hay lỗi non-synthesizable trong `.sv`.
   * **Giải pháp:** Cài **OSS CAD Suite** (Windows native hoặc WSL2 Ubuntu) để `rtl_lint`, `rtl_sim` (xuất `.vcd` thật), `vcd_inspect` và `yosys_synth` hoạt động khép kín trong vòng Ralph / Reflection.
3. **Nạp kho RAG Corpus Verilog thật (`.spec2rtl/rag_corpus/` hoặc dịch vụ RAG HTTP/CLI):**
   * Thay tập mẫu tối giản `DEFAULT_RAG_PATTERNS` trong `rag-bridge.mjs` bằng bộ mẫu SystemVerilog chuẩn tổng hợp được (FSM chuẩn 2/3-always, AXI/APB handshake, FIFO đồng bộ, pipelined arithmetic...).
4. **Chuẩn hóa Testbench kiểm chứng theo chu kỳ (Cycle-Accurate Verification):**
   * Ở nhánh `native_sv`, testbench `rtl_sim` cần đối chiếu cả **giá trị đầu ra lẫn độ trễ chu kỳ & giao thức bắt tay**, tự dump `$dumpfile`/`$dumpvars` để `vcd_inspect` cắt đúng $T_{\text{fail}}$.
5. **Chạy Benchmark thực nghiệm với DeepSeek API thật:**
   * Chọn 2–3 bài toán chuẩn (ví dụ AES-128 datapath từ bài báo `Spec2RTL-Agent`, UART/SPI/FIFO có FSM và timing diagram) chạy end-to-end với `DEEPSEEK_API_KEY` thật để đo tỷ lệ Pass, số lượt `# Intervention`, và tinh chỉnh prompt/preset trước khi chạy spec công nghiệp lớn.
