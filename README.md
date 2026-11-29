# Spec2RTL Dual-Mode Multi-Agent Harness (`@deepseek-ai/dsh@0.2.2-rc.5`)

> Hệ thống tùy biến **DeepSeek Harness (`dsh`)** theo quy trình 4 giai đoạn của bài báo **Spec2RTL-Agent (`arXiv:2506.13905`)**, nâng cấp với **Dual-Mode (`hls_cpp` | `native_sv` | `dual`)**, **Wave DAG Scheduler**, **Interface Contract Lock (KV-Cache safe)**, **6 Role Presets + Ralph Loop**, **RAG Bridge ($K \le 2$)** và **VCD Delta Inspector**.

* 📄 **Báo cáo tích hợp 5 mảng của nhóm, các sai lệch đã sửa & lộ trình chạy thực tế:** [docs/TEAM_INTEGRATION_AND_AUDIT_REPORT.md](./docs/TEAM_INTEGRATION_AND_AUDIT_REPORT.md)
* 🛡️ **Báo cáo kỹ thuật chuyên sâu bộ Hook & Native Cordis Plugin:** [docs/HOOK_SYSTEM_TECHNICAL_REPORT.md](./docs/HOOK_SYSTEM_TECHNICAL_REPORT.md)
* ⚙️ **Hướng dẫn chi tiết Hook & CLI nội bộ:** [spec2rtl-dsh-hooks/README.md](./spec2rtl-dsh-hooks/README.md)

---

## 1. Cấu Trúc Kho Mã Nguồn

```text
dsh-spec2rtl-multiagent/
├── package.json                          # Khai báo @deepseek-ai/dsh@0.2.2-rc.5 + scripts test/configure
├── dsh-spec2rtl-multiagent.cmd           # Launcher chính trên Windows (Multi-Agent + Ralph + Native Plugin)
├── dsh-spec2rtl.cmd                      # Launcher tương thích chế độ Claude Code Hook Bridge (hooks.json)
├── scripts/
│   └── configure-paths.mjs               # Tự động cập nhật đường dẫn patch phù hợp thư mục clone hiện tại
├── .dsh/
│   ├── cordis.patch.yml                  # Patch mặc định cho chế độ hooks.json
│   └── skills/spec2rtl-verilog-hls/      # Bộ 5 Skill chuẩn hóa Stage 1..4 cho dsh-tool-skill
├── .agents/skills/spec2rtl-verilog-hls/  # Bản đồng bộ Skill cho IDE / agent workspace
├── spec2rtl-dsh-hooks/
│   ├── hooks.json                        # 7 hook events chuẩn @deepseek-ai/dsh-hooks-claude-code
│   ├── cordis.patch.yml                  # Overlay Claude Code hook bridge
│   ├── cordis.native.patch.yml           # Overlay Native Cordis Plugin đơn tác tử
│   ├── cordis.multiagent.patch.yml       # Overlay Dual-Mode Multi-Agent (6 Presets + Ralph + ApplyPatch + EDA Tools)
│   ├── lib/
│   │   ├── spec2rtl-engine.mjs           # FSM Dual-Mode, Wave DAG, Contract Lock, Role Guard, Prompt Optimizer
│   │   ├── rag-bridge.mjs                # RAG Retriever K<=2 (HTTP / CLI / Local BM25 .spec2rtl/rag_corpus/)
│   │   └── vcd-inspector.mjs             # IEEE 1364 VCD parser trích bảng delta quanh T_fail
│   ├── native-plugin/
│   │   ├── index.mjs                     # Native Cordis Plugin (hooks + systemPrompt.context + tools.guard + Auto-RAG)
│   │   ├── eda-tools.mjs                 # 8 defineTool: status, rag_query, python_golden_test, cpp_diff_test, vcd_inspect, rtl_lint, rtl_sim, yosys_synth
│   │   └── role-preset.mjs               # Consumer plugin gắn hướng dẫn cho 6 DSH Agent Presets
│   ├── scripts/
│   │   ├── spec2rtl-hook.mjs             # Entrypoint stdin/stdout cho command hooks
│   │   └── spec2rtl-cli.mjs              # CLI quản lý: init --target, status, set-active, mark-hls-optimized, reset
│   └── tests/                            # Suite kiểm thử (19 test cases)
├── tests/
│   ├── test-dsh-cordis.mjs               # Kiểm thử Cordis bridge @deepseek-ai/dsh-hooks-claude-code
│   └── test-dsh-headless-e2e.mjs         # E2E headless spawning dsh.cmd (Scenarios A, B, C với Mock SSE Server)
└── docs/
    ├── TEAM_INTEGRATION_AND_AUDIT_REPORT.md
    └── HOOK_SYSTEM_TECHNICAL_REPORT.md
```

---

## 2. Yêu Cầu Hệ Thống

### Bắt buộc để chạy Harness & Test hiện tại
* **Node.js** `>= 20.x` (khuyên dùng `20` hoặc `22+`)
* **Python 3** (`python` trên PATH, dùng cho `python_golden_test` với `unittest` hoặc `pytest`)
* **C++ Compiler** (`g++` hoặc `clang++` trên PATH, dùng cho `cpp_diff_test`)

### Bắt buộc bổ sung nếu chạy luồng `native_sv` / RTL thật trên phần cứng
* **OSS CAD Suite** (Windows) hoặc **WSL2 Ubuntu** cài sẵn:
  * `verilator` (`rtl_lint` / `rtl_sim`)
  * `iverilog` + `vvp` (`rtl_sim` tạo file `.vcd`)
  * `yosys` (`yosys_synth` kiểm tra tính tổng hợp được & inferred latch)

---

## 3. Hướng Dẫn Cài Đặt

### Bước 1: Clone repo và cài đúng phiên bản DeepSeek Harness

```bash
git clone https://github.com/MKII3184/dsh-spec2rtl-multiagent.git
cd dsh-spec2rtl-multiagent
npm install
```

> [!IMPORTANT]
> Phải giữ đúng phiên bản **`0.2.2-rc.5`** cho cả `@deepseek-ai/dsh`, `@deepseek-ai/dsh-hooks-claude-code` và `@deepseek-ai/dsh-hook-protocol` (đã ghim trong `package.json`). Bản `latest` trên npm của `@deepseek-ai/dsh-hooks-claude-code` (`0.0.1-rc.5`) sẽ bị `dsh@0.2.2-rc.5` tự động vô hiệu hóa khi khởi động.

### Bước 2: Cấu hình đường dẫn tự động cho Cordis Patch

Chạy lệnh sau để ánh xạ đường dẫn tuyệt đối của máy bạn vào các file `cordis*.patch.yml`:

```bash
npm run configure
```

Kiểm tra cấu hình bundle hợp lệ (exit code `0`, không có cảnh báo disable plugin):

```bash
npm run dump-config
```

*(Hoặc trên Windows: `.\dsh-spec2rtl-multiagent.cmd --dump-config` — không truyền thêm `--profile headless` vì file `.cmd` đã đặt sẵn flag này.)*

---

## 4. Hướng Dẫn Sử Dụng

### 4.1. Khai báo API Key & Biến Môi Trường

```powershell
# Bắt buộc khi chạy với DeepSeek API thật
$env:DEEPSEEK_API_KEY = "sk-..."

# Tùy chọn: luồng mặc định ('hls_cpp' | 'native_sv' | 'dual')
$env:SPEC2RTL_TARGET_FLOW = "native_sv"

# Tùy chọn: kết nối kho RAG ngoài (nếu không đặt sẽ fallback về .spec2rtl/rag_corpus/ hoặc mẫu mặc định)
$env:SPEC2RTL_RAG_URL = "http://127.0.0.1:8000/retrieve"
# Hoặc CLI retriever: $env:SPEC2RTL_RAG_CMD = "python path/to/rag_cli.py"
$env:SPEC2RTL_RAG_TIMEOUT_MS = "1200"
```

### 4.2. Khởi tạo Workspace Mạch Phần Cứng Mới

```bash
# Khởi tạo ở chế độ SystemVerilog trực tiếp (native_sv), HLS C++ (hls_cpp) hoặc song song (dual)
node spec2rtl-dsh-hooks/scripts/spec2rtl-cli.mjs init --target native_sv --cwd /path/to/your-rtl-project

# Kiểm tra tiến độ Stage 1..4, Execution Waves & Contract Lock
node spec2rtl-dsh-hooks/scripts/spec2rtl-cli.mjs status --cwd /path/to/your-rtl-project
```

### 4.3. Chạy DeepSeek Harness ở Chế Độ Multi-Agent + Ralph

```powershell
# Chạy headless trong thư mục dự án phần cứng của bạn
D:\path\to\dsh-spec2rtl-multiagent\dsh-spec2rtl-multiagent.cmd "Implement SubBytes module from spec/aes_spec.md in SystemVerilog"
```

Nếu muốn chạy Web UI hoặc chế độ Native đơn tác tử:
```powershell
.\node_modules\.bin\dsh.cmd --profile web --patch ".\spec2rtl-dsh-hooks\cordis.multiagent.patch.yml"
```

### 4.4. Quy Trình 4 Giai Đoạn & Công Cụ Tích Hợp

1. **Stage 1 — Understanding & Contract Lock (`spec-architect`):** Đọc spec và xuất `.spec2rtl/summaries.md`, `.spec2rtl/plan.json` (khai báo `subfunctions`, `calls` DAG, `complexity`, `target_flow`), `.spec2rtl/info_dictionary.json`. Sau khi pass, hệ thống bật `contract_locked` và ghim `<spec2rtl_pinned_contract>` qua `systemPrompt.context`.
2. **Stage 2 — Wave-Parallel Progressive Coding (`pseudo-coder` $\rightarrow$ `python-coder` $\rightarrow$ `coder-workhorse`):** Đi theo từng Wave phụ thuộc: `.spec2rtl/pseudocode/<fn>.md` $\rightarrow$ Python Golden (`python_golden_test`) $\rightarrow$ C++ (`cpp_diff_test`) hoặc SystemVerilog (`rtl_lint` + `rtl_sim`). Tự động tiêm tối đa $K \le 2$ mẫu RAG trong `agent/pre-step`.
3. **Stage 3 — Adaptive Reflection & Cross-Audit (`cross-auditor` + `ralph`):** Khi fail $\ge 2$ lần, bật `cross_audit_recommended`, đọc bảng delta từ `vcd_inspect`, chọn `choice_1..4` và ghi bài học vào `.spec2rtl/prompt_lessons.json`. Hook `agent/turn-stopping` chặn dừng sớm cho tới khi xong hoặc chạm trần giới hạn để chuyển sang hỏi kỹ sư.
4. **Stage 4 — Optimization & Conversion:** Kiểm tra gate trước khi cho chạy công cụ HLS (`stratus_hls`, `vitis_hls`, `catapult`, `bambu`) hoặc đóng gói RTL đã pass `rtl_lint` + `rtl_sim` + `yosys_synth`.

---

## 5. Chạy Bộ Kiểm Thử (Tests)

Toàn bộ bộ kiểm thử dưới đây có thể chạy không cần DeepSeek API key (dùng Mock SSE Server nội bộ + `python` / `g++` thật trên máy):

```bash
# Chạy toàn bộ test suite (19 tests + Cordis bridge 6 checks + Headless E2E Scenarios A, B, C)
npm run test:all

# Hoặc chạy riêng từng phần:
npm test              # Unit, VCD, RAG, Wave DAG, Role/Contract Guards, Live Cordis Plugin
npm run test:cordis   # Tích hợp @deepseek-ai/dsh-hooks-claude-code@0.2.2-rc.5
npm run test:e2e      # Chạy tiến trình dsh.cmd thật với Mock SSE Server
```
