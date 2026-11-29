#!/usr/bin/env node
/**
 * DeepSeek Harness Command Hook Entrypoint for Spec2RTL-Agent.
 * Reads JSON payload from stdin, runs handleHookEvent, and emits JSON to stdout.
 *
 * Usage:
 *   node spec2rtl-hook.mjs <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop|SubagentStart|SubagentStop>
 */

import fs from 'node:fs';
import { handleHookEvent } from '../lib/spec2rtl-engine.mjs';

const VALID_EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'SubagentStart',
  'SubagentStop',
]);

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const eventName = process.argv[2];
  if (!eventName || !VALID_EVENTS.has(eventName)) {
    process.stderr.write(`spec2rtl-hook: invalid or missing event name "${eventName || ''}"\n`);
    process.exit(1);
  }

  const rawInput = readStdinSync().trim();
  let payload = {};
  if (rawInput.length > 0) {
    try {
      payload = JSON.parse(rawInput);
    } catch (err) {
      process.stderr.write(`spec2rtl-hook: failed to parse stdin JSON: ${err.message}\n`);
      process.exit(1);
    }
  }

  const result = handleHookEvent(eventName, payload);

  if (result.stderr) {
    process.stderr.write(result.stderr + '\n');
  }
  if (result.stdoutJson !== undefined) {
    process.stdout.write(JSON.stringify(result.stdoutJson) + '\n');
  }

  process.exit(result.exitCode ?? 0);
}

main();
