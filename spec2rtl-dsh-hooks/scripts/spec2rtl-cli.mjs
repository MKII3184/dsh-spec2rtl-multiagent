#!/usr/bin/env node
/**
 * Spec2RTL-Agent Management CLI
 * Allows engineers or CI scripts to inspect workflow metrics, initialize a spec workspace,
 * mark stages/optimizations complete, or reset state.
 */

import path from 'node:path';
import {
  PHASES,
  createDefaultState,
  ensureSpec2RtlDir,
  formatWorkflowBanner,
  loadLessons,
  loadState,
  saveState,
} from '../lib/spec2rtl-engine.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function printHelp() {
  console.log(
    [
      'Spec2RTL-Agent Hook CLI',
      'Commands:',
      '  init [--spec <path>] [--target <hls_cpp|native_sv|dual>] [--cwd <dir>]  Initialize .spec2rtl state',
      '  status [--cwd <dir>]                                                  Show phase, waves, sub-functions & metrics',
      '  set-active <name> [--cwd <dir>]                                       Switch active sub-function',
      '  mark-hls-optimized [--path <cpp>]                                     Mark C++ code ready for HLS tool',
      '  mark-completed                                                        Mark pipeline as completed',
      '  reset [--spec <path>] [--target <hls_cpp|native_sv|dual>] [--cwd <dir>] Reset state to Understanding',
    ].join('\n')
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const cmd = args._[0] || 'status';
  const cwd = path.resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd());

  switch (cmd) {
    case 'init': {
      ensureSpec2RtlDir(cwd);
      const spec = typeof args.spec === 'string' ? args.spec : '';
      const targetFlow = typeof args.target === 'string' ? args.target : undefined;
      const state = createDefaultState(cwd, spec, targetFlow);
      saveState(cwd, state);
      console.log(`Initialized Spec2RTL-Agent workspace (${state.target_flow}) in ${path.join(cwd, '.spec2rtl')}`);
      if (state.spec_path) console.log(`Target specification: ${state.spec_path}`);
      break;
    }

    case 'status': {
      const state = loadState(cwd);
      const lessons = loadLessons(cwd);
      console.log(formatWorkflowBanner(state, lessons));
      console.log('\nDetailed Sub-functions:');
      if (state.subfunctions.length === 0) {
        console.log('  (none decomposed yet)');
      } else {
        for (const sf of state.subfunctions) {
          console.log(
            `  - ${sf.name} [W${sf.wave ?? 0}, ${sf.complexity || 'simple'}]: pseudo=${sf.pseudocode_verified} | python=${sf.python_verified} | cpp=${sf.cpp_verified} | sv=${Boolean(sf.sv_verified)} | attempts=${sf.coding_attempts}`
          );
        }
      }
      break;
    }

    case 'set-active': {
      const name = args._[1] || (typeof args.name === 'string' ? args.name : '');
      if (!name) {
        console.error('Usage: spec2rtl-cli.mjs set-active <subfunction_name> [--cwd <dir>]');
        process.exit(1);
      }
      const state = loadState(cwd);
      if (!state.subfunctions.some((s) => s.name === name)) {
        console.error(`Sub-function "${name}" not found in state.`);
        process.exit(1);
      }
      state.active_subfunction = name;
      saveState(cwd, state);
      console.log(`Active sub-function set to "${name}".`);
      break;
    }

    case 'mark-hls-optimized': {
      const state = loadState(cwd);
      state.hls.code_optimized = true;
      if (typeof args.path === 'string' && args.path) state.hls.optimized_cpp_path = args.path;
      state.phase = PHASES.HLS_CONVERSION;
      saveState(cwd, state);
      console.log('Marked HLS code optimization as complete.');
      break;
    }

    case 'mark-completed': {
      const state = loadState(cwd);
      state.hls.hls_verified = true;
      state.phase = PHASES.COMPLETED;
      saveState(cwd, state);
      console.log('Marked Spec2RTL-Agent pipeline as COMPLETED.');
      break;
    }

    case 'reset': {
      ensureSpec2RtlDir(cwd);
      const spec = typeof args.spec === 'string' ? args.spec : '';
      const targetFlow = typeof args.target === 'string' ? args.target : undefined;
      const state = createDefaultState(cwd, spec, targetFlow);
      saveState(cwd, state);
      console.log(`Reset .spec2rtl/state.json (${state.target_flow}) to initial Understanding phase.`);
      break;
    }

    default: {
      printHelp();
      if (cmd !== 'help') process.exit(1);
    }
  }
}

main();
