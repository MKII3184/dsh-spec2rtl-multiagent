/**
 * Pluggable Hardware Pattern RAG Bridge for Spec2RTL-Agent.
 * Designed as the clean boundary for Thảo's Verilog/HLS RAG module:
 *   1. External HTTP retriever (SPEC2RTL_RAG_URL) with strict timeout
 *   2. External CLI retriever (SPEC2RTL_RAG_CMD) with strict timeout
 *   3. Built-in + workspace (.spec2rtl/rag_corpus/) lightweight BM25 pattern corpus
 *
 * Always caps returned results to max 2 patterns (K <= 2) to protect LLM context.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_RAG_PATTERNS = [
  {
    id: 'sv-sync-reset-fsm',
    flow: 'native_sv',
    tags: ['fsm', 'state', 'machine', 'control', 'uart', 'spi', 'controller', 'seq'],
    title: 'Synthesizable 2-Block FSM (always_ff + always_comb, zero-latch)',
    notes: 'Use non-blocking <= in always_ff and assign defaults at top of always_comb.',
    code: [
      'typedef enum logic [1:0] { IDLE, RUN, DONE } state_t;',
      'state_t state, next_state;',
      'always_ff @(posedge clk or negedge rst_n) begin',
      '  if (!rst_n) state <= IDLE;',
      '  else        state <= next_state;',
      'end',
      'always_comb begin',
      '  next_state = state; // prevent inferred latch',
      '  case (state)',
      '    IDLE: if (start) next_state = RUN;',
      '    RUN:  if (done_cond) next_state = DONE;',
      '    DONE: next_state = IDLE;',
      '    default: next_state = IDLE;',
      '  endcase',
      'end',
    ].join('\n'),
  },
  {
    id: 'sv-sync-fifo',
    flow: 'native_sv',
    tags: ['fifo', 'queue', 'buffer', 'memory', 'ring', 'wrap', 'pointer', 'full', 'empty'],
    title: 'Parameterized Synchronous FIFO with Wrap-Bit Pointers',
    notes: 'Extra MSB wrap bit distinguishes full from empty without wasting a slot.',
    code: [
      'logic [DATA_W-1:0] mem [0:DEPTH-1];',
      'logic [ADDR_W:0]   wr_ptr, rd_ptr;',
      'assign empty = (wr_ptr == rd_ptr);',
      'assign full  = (wr_ptr[ADDR_W] != rd_ptr[ADDR_W]) && (wr_ptr[ADDR_W-1:0] == rd_ptr[ADDR_W-1:0]);',
      'always_ff @(posedge clk or negedge rst_n) begin',
      '  if (!rst_n) begin wr_ptr <= \'0; rd_ptr <= \'0; end',
      '  else begin',
      '    if (wr_en && !full)  begin mem[wr_ptr[ADDR_W-1:0]] <= din; wr_ptr <= wr_ptr + 1\'b1; end',
      '    if (rd_en && !empty) begin dout <= mem[rd_ptr[ADDR_W-1:0]]; rd_ptr <= rd_ptr + 1\'b1; end',
      '  end',
      'end',
    ].join('\n'),
  },
  {
    id: 'sv-sbox-lut-aes',
    flow: 'native_sv',
    tags: ['aes', 'subbytes', 'sbox', 'lut', 'cipher', 'crypto', 'rom', 'lookup'],
    title: 'Pure Combinational S-Box / Lookup ROM Function',
    notes: 'Keep table lookup combinational or single-cycle registered matching Python golden latency.',
    code: [
      'function automatic logic [7:0] aes_sbox(input logic [7:0] in_byte);',
      '  case (in_byte)',
      '    8\'h00: return 8\'h63;',
      '    8\'h01: return 8\'h7c;',
      '    default: return 8\'h00; // fill full 256-entry LUT per FIPS-197',
      '  endcase',
      'endfunction',
    ].join('\n'),
  },
  {
    id: 'hls-static-pipeline-aes',
    flow: 'hls_cpp',
    tags: ['hls', 'cpp', 'aes', 'subbytes', 'shiftrows', 'mixcolumns', 'pipeline', 'ap_uint', 'pragma'],
    title: 'Synthesizable C++ HLS Static Array & Fixed Bitwidth Pattern',
    notes: 'Avoid malloc/std::vector/recursion; partition small state arrays completely for II=1.',
    code: [
      '#include <cstdint>',
      'void sub_bytes_hls(uint8_t state[16]) {',
      '#pragma HLS INLINE off',
      '#pragma HLS ARRAY_PARTITION variable=state complete dim=1',
      '  for (int i = 0; i < 16; ++i) {',
      '#pragma HLS UNROLL',
      '    state[i] = SBOX[state[i]];',
      '  }',
      '}',
    ].join('\n'),
  },
  {
    id: 'hls-stream-dataflow',
    flow: 'hls_cpp',
    tags: ['hls', 'cpp', 'stream', 'dataflow', 'cipher', 'hmac', 'dss', 'top'],
    title: 'Top-Level HLS Dataflow Pattern with Static Buffers',
    notes: 'Use bounded loops and static buffers between stages before Stratus/Vitis HLS.',
    code: [
      'void top_hls(const uint8_t in[16], const uint8_t round_keys[176], uint8_t out[16]) {',
      '#pragma HLS ARRAY_PARTITION variable=in complete',
      '#pragma HLS ARRAY_PARTITION variable=out complete',
      '  uint8_t state[16];',
      '#pragma HLS ARRAY_PARTITION variable=state complete',
      '  for (int i = 0; i < 16; ++i) state[i] = in[i];',
      '  // Invoke verified leaf functions sequentially',
      '  for (int i = 0; i < 16; ++i) out[i] = state[i];',
      '}',
    ].join('\n'),
  },
];

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

function loadWorkspaceCorpus(cwd) {
  if (!cwd) return [];
  const corpusDir = path.join(cwd, '.spec2rtl', 'rag_corpus');
  if (!fs.existsSync(corpusDir)) return [];
  const loaded = [];
  try {
    for (const entry of fs.readdirSync(corpusDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(corpusDir, entry.name);
      if (entry.name.endsWith('.json')) {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (item && typeof item.code === 'string') loaded.push(item);
        }
      } else if (/\.(sv|v|cpp|hpp|h)$/i.test(entry.name)) {
        loaded.push({
          id: entry.name,
          flow: /\.(sv|v)$/i.test(entry.name) ? 'native_sv' : 'hls_cpp',
          tags: tokenize(entry.name),
          title: `Workspace Pattern: ${entry.name}`,
          notes: 'User-provided workspace RAG reference.',
          code: fs.readFileSync(full, 'utf8').slice(0, 2400),
        });
      }
    }
  } catch {
    return loaded;
  }
  return loaded;
}

function scorePattern(pattern, queryTokens, targetFlow) {
  let flowBoost = 0;
  if (targetFlow === 'dual' || !pattern.flow || pattern.flow === targetFlow) {
    flowBoost = 1;
  } else {
    return -1;
  }
  const haystack = new Set([
    ...(Array.isArray(pattern.tags) ? pattern.tags.map((t) => String(t).toLowerCase()) : []),
    ...tokenize(pattern.title),
    ...tokenize(pattern.id),
  ]);
  let overlap = 0;
  for (const qt of queryTokens) {
    if (haystack.has(qt)) overlap += 2;
    else {
      for (const h of haystack) {
        if (h.includes(qt) || qt.includes(h)) {
          overlap += 1;
          break;
        }
      }
    }
  }
  return overlap > 0 ? overlap + flowBoost : 0;
}

/**
 * Retrieve up to K<=2 relevant hardware reference patterns within a strict timeout.
 */
export async function retrieveHardwarePatterns(query, options = {}) {
  const cwd = options.cwd || process.cwd();
  const targetFlow = options.targetFlow || 'hls_cpp';
  const limit = Math.min(Math.max(1, Number(options.limit) || 2), 2);
  const timeoutMs = Math.min(Math.max(100, Number(options.timeoutMs) || 1500), 5000);
  const ragUrl = options.url ?? process.env.SPEC2RTL_RAG_URL;
  const ragCmd = options.cmd ?? process.env.SPEC2RTL_RAG_CMD;

  // 1. Optional external HTTP RAG retriever (Thảo integration seam)
  if (ragUrl) {
    try {
      const res = await fetch(ragUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, targetFlow, limit }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const data = await res.json();
        const items = Array.isArray(data?.patterns) ? data.patterns.slice(0, limit) : [];
        if (items.length > 0) {
          return { ok: true, source: 'external_http', patterns: items };
        }
      }
    } catch {
      // Fall through safely on timeout/network failure
    }
  }

  // 2. Optional external CLI RAG retriever (Thảo integration seam)
  if (ragCmd) {
    try {
      const parts = ragCmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      const exe = parts[0]?.replace(/^"|"$/g, '');
      const args = parts.slice(1).map((a) => a.replace(/^"|"$/g, ''));
      if (exe) {
        const { stdout } = await execFileAsync(exe, [...args, '--query', String(query || ''), '--limit', String(limit)], {
          cwd,
          timeout: timeoutMs,
          encoding: 'utf8',
        });
        const data = JSON.parse(stdout);
        const items = Array.isArray(data?.patterns) ? data.patterns.slice(0, limit) : Array.isArray(data) ? data.slice(0, limit) : [];
        if (items.length > 0) {
          return { ok: true, source: 'external_cli', patterns: items };
        }
      }
    } catch {
      // Fall through safely to built-in corpus
    }
  }

  // 3. Built-in + workspace .spec2rtl/rag_corpus/ BM25 fallback
  const queryTokens = tokenize(query);
  const pool = [...loadWorkspaceCorpus(cwd), ...DEFAULT_RAG_PATTERNS];
  const ranked = pool
    .map((pattern) => ({ pattern, score: scorePattern(pattern, queryTokens, targetFlow) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.pattern);

  return { ok: true, source: 'local_corpus', patterns: ranked };
}

export function formatRagContextBlock(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return '';
  const blocks = patterns.slice(0, 2).map((p) => {
    return [
      `<reference_hardware_pattern id="${p.id || 'pattern'}" flow="${p.flow || 'any'}">`,
      `// ${p.title || 'Reference Pattern'}`,
      p.notes ? `// Note: ${p.notes}` : '',
      p.code,
      '</reference_hardware_pattern>',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return (
    blocks.join('\n\n') +
    '\n[RAG Rule: Follow .spec2rtl/info_dictionary.json pinout & bitwidths strictly; adapt idioms without copying sample port names.]'
  );
}
