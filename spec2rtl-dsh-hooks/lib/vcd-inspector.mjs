/**
 * Pure JavaScript IEEE 1364 VCD Parser & Delta Window Inspector.
 * Extracts the first failing cycle (or requested timestamp) and formats a compact
 * Markdown table [T_fail - beforeCycles .. T_fail + afterCycles] (< 40 lines)
 * so LLM Context Windows never overflow on multi-megabyte VCD files.
 */

function normalizeSignalName(scopeStack, ref) {
  return scopeStack.length > 0 ? `${scopeStack.join('.')}.${ref}` : ref;
}

/**
 * Parse a VCD string into signal definitions and ordered time-step snapshots.
 * @param {string} vcdText
 */
export function parseVcd(vcdText) {
  const text = String(vcdText || '');
  const tokens = text.match(/\$enddefinitions|\$[a-zA-Z0-9_]+|\$end|#\d+|[bBrR][^\s]+|[01xXzZ][^\s]+|[^\s]+/g) || [];

  const scopeStack = [];
  const signalsById = new Map();
  const signalOrder = [];
  const changes = [];
  let timescale = '1ns';
  let inDefs = true;
  let currentTime = 0;

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok === '$enddefinitions') {
      while (i < tokens.length && tokens[i] !== '$end') i++;
      inDefs = false;
      i++;
      continue;
    }

    if (inDefs) {
      if (tok === '$timescale') {
        const parts = [];
        i++;
        while (i < tokens.length && tokens[i] !== '$end') {
          parts.push(tokens[i]);
          i++;
        }
        if (parts.length > 0) timescale = parts.join('');
        i++;
        continue;
      }

      if (tok === '$scope') {
        // $scope <type> <name> $end
        const scopeName = tokens[i + 2];
        if (scopeName && scopeName !== '$end') scopeStack.push(scopeName);
        while (i < tokens.length && tokens[i] !== '$end') i++;
        i++;
        continue;
      }

      if (tok === '$upscope') {
        scopeStack.pop();
        while (i < tokens.length && tokens[i] !== '$end') i++;
        i++;
        continue;
      }

      if (tok === '$var') {
        // $var <type> <size> <id> <ref> [bitselect] $end
        const type = tokens[i + 1];
        const size = Number(tokens[i + 2]) || 1;
        const id = tokens[i + 3];
        const refParts = [];
        let j = i + 4;
        while (j < tokens.length && tokens[j] !== '$end') {
          refParts.push(tokens[j]);
          j++;
        }
        const ref = refParts.join('');
        const fullName = normalizeSignalName(scopeStack, ref);
        if (id) {
          if (!signalsById.has(id)) {
            const info = { id, type, size, ref, fullName };
            signalsById.set(id, info);
            signalOrder.push(info);
          }
        }
        i = j + 1;
        continue;
      }

      if (tok.startsWith('$')) {
        while (i < tokens.length && tokens[i] !== '$end') i++;
        i++;
        continue;
      }

      i++;
      continue;
    }

    // Value change dump section
    if (tok === '$dumpvars' || tok === '$dumpon' || tok === '$dumpoff' || tok === '$end' || tok === '$comment') {
      if (tok === '$comment') {
        while (i < tokens.length && tokens[i] !== '$end') i++;
      }
      i++;
      continue;
    }

    if (tok.startsWith('#')) {
      currentTime = Number(tok.slice(1));
      changes.push({ time: currentTime, updates: [] });
      i++;
      continue;
    }

    if ((tok[0] === 'b' || tok[0] === 'B' || tok[0] === 'r' || tok[0] === 'R') && tokens[i + 1]) {
      const val = tok.slice(1);
      const id = tokens[i + 1];
      if (changes.length === 0) changes.push({ time: currentTime, updates: [] });
      changes[changes.length - 1].updates.push({ id, val });
      i += 2;
      continue;
    }

    if ('01xXzZ'.includes(tok[0]) && tok.length >= 2) {
      const val = tok[0];
      const id = tok.slice(1);
      if (changes.length === 0) changes.push({ time: currentTime, updates: [] });
      changes[changes.length - 1].updates.push({ id, val });
      i++;
      continue;
    }

    i++;
  }

  // Merge updates per timestamp and compute full state snapshots
  const snapshots = [];
  const state = {};
  for (const s of signalOrder) state[s.id] = 'x';

  const byTime = new Map();
  for (const ch of changes) {
    let bucket = byTime.get(ch.time);
    if (!bucket) {
      bucket = [];
      byTime.set(ch.time, bucket);
    }
    bucket.push(...ch.updates);
  }

  const sortedTimes = [...byTime.keys()].sort((a, b) => a - b);
  for (const t of sortedTimes) {
    for (const u of byTime.get(t)) {
      state[u.id] = u.val;
    }
    snapshots.push({ time: t, values: { ...state } });
  }

  return { timescale, signals: signalOrder, snapshots };
}

function formatSignalVal(raw, size) {
  if (raw === undefined) return 'x';
  if (size <= 1 || /[xXzZ]/.test(raw)) return raw;
  if (/^[01]+$/.test(raw)) {
    const n = parseInt(raw, 2);
    if (Number.isSafeInteger(n)) return size <= 4 ? raw : `0x${n.toString(16)}`;
  }
  return raw;
}

/**
 * Inspect VCD waveform and extract a concise Markdown table around the first failure cycle.
 */
export function inspectVcdDelta(vcdText, options = {}) {
  const parsed = parseVcd(vcdText);
  if (parsed.signals.length === 0 || parsed.snapshots.length === 0) {
    return {
      ok: false,
      error: 'Empty or invalid VCD content (no $var definitions or timestamps found).',
      markdown: 'VCD Inspector: no signals or timestamps found.',
    };
  }

  const {
    failTime = null,
    failCycle = null,
    clockPattern = /(^|\.)(clk|clock|i_clk)$/i,
    errorPattern = /(err|error|fail|mismatch|tb_fail|assertion)/i,
    beforeCycles = 5,
    afterCycles = 2,
    maxSignals = 14,
  } = options;

  const clkSig = parsed.signals.find((s) => clockPattern.test(s.fullName)) || parsed.signals.find((s) => /clk/i.test(s.ref));

  // Build cycle-aligned view if a clock exists; otherwise step-aligned over snapshots
  let frames = [];
  if (clkSig) {
    let prevClk = null;
    let cycle = 0;
    for (const snap of parsed.snapshots) {
      const clkVal = snap.values[clkSig.id];
      if (clkVal === '1' && prevClk !== '1') {
        cycle += 1;
        frames.push({ cycle, time: snap.time, values: snap.values });
      }
      prevClk = clkVal;
    }
    if (frames.length === 0) {
      frames = parsed.snapshots.map((s, idx) => ({ cycle: idx, time: s.time, values: s.values }));
    }
  } else {
    frames = parsed.snapshots.map((s, idx) => ({ cycle: idx, time: s.time, values: s.values }));
  }

  // Locate target failure frame index
  let targetIdx = -1;
  if (typeof failTime === 'number' && Number.isFinite(failTime)) {
    targetIdx = frames.findIndex((f) => f.time >= failTime);
    if (targetIdx < 0) targetIdx = frames.length - 1;
  } else if (typeof failCycle === 'number' && Number.isFinite(failCycle)) {
    targetIdx = frames.findIndex((f) => f.cycle >= failCycle);
    if (targetIdx < 0) targetIdx = frames.length - 1;
  } else {
    const errSignals = parsed.signals.filter((s) => errorPattern.test(s.ref) || errorPattern.test(s.fullName));
    if (errSignals.length > 0) {
      targetIdx = frames.findIndex((f) =>
        errSignals.some((es) => {
          const val = String(f.values[es.id] ?? '');
          return val !== '0' && /^0*1/.test(val.replace(/[^01]/g, ''));
        })
      );
    }
    if (targetIdx < 0) targetIdx = Math.max(0, frames.length - 1);
  }

  const startIdx = Math.max(0, targetIdx - beforeCycles);
  const endIdx = Math.min(frames.length - 1, targetIdx + afterCycles);
  const windowFrames = frames.slice(startIdx, endIdx + 1);
  const targetFrame = frames[targetIdx];

  const selectedSignals = parsed.signals.slice(0, maxSignals);
  const headers = ['Cycle', `Time (${parsed.timescale})`, ...selectedSignals.map((s) => s.ref)];
  const sep = headers.map(() => '---');
  const rows = windowFrames.map((f) => {
    const isFail = f === targetFrame;
    const cycLabel = isFail ? `**${f.cycle} (FAIL)**` : String(f.cycle);
    const cells = [
      cycLabel,
      String(f.time),
      ...selectedSignals.map((s) => formatSignalVal(f.values[s.id], s.size)),
    ];
    return `| ${cells.join(' | ')} |`;
  });

  const mdLines = [
    `### VCD Delta Inspector (Cycle ${targetFrame.cycle}, Time ${targetFrame.time}${parsed.timescale})`,
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows,
  ];
  if (parsed.signals.length > maxSignals) {
    mdLines.push(`*(Showing ${maxSignals}/${parsed.signals.length} signals to stay compact)*`);
  }

  return {
    ok: true,
    timescale: parsed.timescale,
    failCycle: targetFrame.cycle,
    failTime: targetFrame.time,
    windowStartTime: windowFrames[0]?.time ?? targetFrame.time,
    windowEndTime: windowFrames[windowFrames.length - 1]?.time ?? targetFrame.time,
    signals: selectedSignals.map((s) => s.fullName),
    rows: windowFrames.length,
    markdown: mdLines.join('\n'),
  };
}
