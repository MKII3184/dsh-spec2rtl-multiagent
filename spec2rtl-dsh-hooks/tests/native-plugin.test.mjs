import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localBasePkg = path.resolve(__dirname, '../../node_modules/@deepseek-ai/dsh-base/package.json');
const dshRoot = fs.existsSync(localBasePkg)
  ? path.resolve(__dirname, '../..')
  : (process.env.DSH_ROOT || 'D:/deepseek-harness');
const baseReq = createRequire(path.join(dshRoot, 'node_modules/@deepseek-ai/dsh-base/package.json'));
const dshReq = createRequire(path.join(dshRoot, 'node_modules/@deepseek-ai/dsh/package.json'));

const { Context } = baseReq('@deepseek-ai/cordis');
const { SessionStore } = baseReq('@deepseek-ai/dsh-session');
const jsonlPersistence = baseReq('@deepseek-ai/dsh-session-persistence-jsonl');
const { SessionProjectionRegistry } = baseReq('@deepseek-ai/dsh-session-projection');
const { SystemPrompt } = baseReq('@deepseek-ai/dsh-system-prompt');
const { LocalFileSystem } = baseReq('@deepseek-ai/dsh-fs-local');
const { WorkingDirectoryService } = baseReq('@deepseek-ai/dsh-working-directory');
const { AgentRegistry } = baseReq('@deepseek-ai/dsh-agent');
const { LlmRuntime, LlmAdapter } = baseReq('@deepseek-ai/dsh-llm');
const { ToolsService } = baseReq('@deepseek-ai/dsh-tools');
const dshToolExecutorNative = baseReq('@deepseek-ai/dsh-tool-executor-native');
const { AgentLoop } = baseReq('@deepseek-ai/dsh-agent-loop');
const dshToolFs = baseReq('@deepseek-ai/dsh-tool-fs');
const dshToolStrReplaceEditor = dshReq('@deepseek-ai/dsh-tool-str-replace-editor');

import * as nativePlugin from '../native-plugin/index.mjs';
import { loadState, PHASES } from '../lib/spec2rtl-engine.mjs';

class ScriptedLlmAdapter extends LlmAdapter {
  constructor(handler) {
    super();
    this.handler = handler;
    this.calls = [];
  }
  providerInfo(provider) {
    return { id: provider, name: provider };
  }
  async *stream(options) {
    const idx = this.calls.length;
    this.calls.push(options);
    const chunks = await this.handler(idx, options);
    for (const chunk of chunks) {
      yield chunk;
    }
  }
}

async function waitUntil(pred, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('native-plugin works with real AgentLoop, ReactLoopInbox, ToolRuntime, dsh-tool-fs, and str_replace_editor', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec2rtl-native-e2e-'));
  const workspaceDir = path.join(rootTmp, 'workspace');
  const sessionsDir = path.join(rootTmp, 'sessions');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  let llmCallCount = 0;
  const scripted = new ScriptedLlmAdapter(async (callIdx, options) => {
    llmCallCount++;
    // Turn 1 Step 1: Try blocked write src/sub_bytes.cpp (Stage 1 blocks!) AND read/view with str_replace_editor (allowed)
    if (callIdx === 0) {
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc_blocked_cpp',
          name: 'write',
          argumentsDelta: JSON.stringify({ file_path: 'src/sub_bytes.cpp', content: 'void sub_bytes(){}' }),
        },
        {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'tc_blocked_cpp',
            name: 'write',
            arguments: JSON.stringify({ file_path: 'src/sub_bytes.cpp', content: 'void sub_bytes(){}' }),
          },
        },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc_summary',
          name: 'write',
          argumentsDelta: JSON.stringify({
            file_path: '.spec2rtl/summaries.md',
            content: '# AES Spec Summary\nSubBytes byte substitution per FIPS-197.',
          }),
        },
        {
          type: 'block-end',
          index: 1,
          block: {
            type: 'tool-call',
            id: 'tc_summary',
            name: 'write',
            arguments: JSON.stringify({
              file_path: '.spec2rtl/summaries.md',
              content: '# AES Spec Summary\nSubBytes byte substitution per FIPS-197.',
            }),
          },
        },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ];
    }

    // Step 2: Test str_replace_editor view (requires absolute path in DSH!) and write invalid plan.json (post-execute blocks!)
    if (callIdx === 1) {
      const absSummaryPath = path.join(workspaceDir, '.spec2rtl', 'summaries.md');
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc_view_sre',
          name: 'str_replace_editor',
          argumentsDelta: JSON.stringify({ command: 'view', path: absSummaryPath }),
        },
        {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'tc_view_sre',
            name: 'str_replace_editor',
            arguments: JSON.stringify({ command: 'view', path: absSummaryPath }),
          },
        },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc_bad_plan',
          name: 'write',
          argumentsDelta: JSON.stringify({
            file_path: '.spec2rtl/plan.json',
            content: JSON.stringify({ subfunctions: [] }),
          }),
        },
        {
          type: 'block-end',
          index: 1,
          block: {
            type: 'tool-call',
            id: 'tc_bad_plan',
            name: 'write',
            arguments: JSON.stringify({
              file_path: '.spec2rtl/plan.json',
              content: JSON.stringify({ subfunctions: [] }),
            }),
          },
        },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ];
    }

    // Step 3: Write valid plan.json + info_dictionary.json
    if (callIdx === 2) {
      const planJson = JSON.stringify({ subfunctions: ['SubBytes'] }, null, 2);
      const infoJson = JSON.stringify(
        [
          {
            name: 'SubBytes',
            inputs: ['state: uint8[16]'],
            outputs: ['out: uint8[16]'],
            functionality: 'S-Box byte substitution',
            steps: ['Substitute each byte via S-Box'],
            reference: 'FIPS-197 Sec 5.1.1',
          },
        ],
        null,
        2
      );
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc_good_plan',
          name: 'write',
          argumentsDelta: JSON.stringify({ file_path: '.spec2rtl/plan.json', content: planJson }),
        },
        {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'tc_good_plan',
            name: 'write',
            arguments: JSON.stringify({ file_path: '.spec2rtl/plan.json', content: planJson }),
          },
        },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc_good_info',
          name: 'write',
          argumentsDelta: JSON.stringify({ file_path: '.spec2rtl/info_dictionary.json', content: infoJson }),
        },
        {
          type: 'block-end',
          index: 1,
          block: {
            type: 'tool-call',
            id: 'tc_good_info',
            name: 'write',
            arguments: JSON.stringify({ file_path: '.spec2rtl/info_dictionary.json', content: infoJson }),
          },
        },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ];
    }

    // Step 4: Try to finish turn early -> Stop hook (agent/turn-stopping) steers with unique message.id!
    if (callIdx === 3) {
      return [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'Stage 1 done, stopping temporarily.' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'Stage 1 done, stopping temporarily.' } },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ];
    }

    // Step 5 (steered by Stop hook!): create pseudocode & python via str_replace_editor + apply_patch!
    if (callIdx === 4) {
      const absPseudoPath = path.join(workspaceDir, '.spec2rtl', 'pseudocode', 'SubBytes.md');
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc_pseudo',
          name: 'str_replace_editor',
          argumentsDelta: JSON.stringify({
            command: 'create',
            path: absPseudoPath,
            file_text: '# SubBytes pseudocode\nfor i in 0..15: out[i] = SBOX[in[i]]',
          }),
        },
        {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'tc_pseudo',
            name: 'str_replace_editor',
            arguments: JSON.stringify({
              command: 'create',
              path: absPseudoPath,
              file_text: '# SubBytes pseudocode\nfor i in 0..15: out[i] = SBOX[in[i]]',
            }),
          },
        },
        { type: 'block-start', index: 1, blockType: 'tool-call' },
        {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc_py_patch',
          name: 'apply_patch',
          argumentsDelta: JSON.stringify({
            input: '*** Begin Patch\n*** Add File: src/sub_bytes.py\n+def sub_bytes(s):\n+    return s\n*** End Patch',
          }),
        },
        {
          type: 'block-end',
          index: 1,
          block: {
            type: 'tool-call',
            id: 'tc_py_patch',
            name: 'apply_patch',
            arguments: JSON.stringify({
              input: '*** Begin Patch\n*** Add File: src/sub_bytes.py\n+def sub_bytes(s):\n+    return s\n*** End Patch',
            }),
          },
        },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ];
    }

    // Subsequent calls: finish cleanly until Stop hook hits max_stop_blocks & escalates (proving repeated unique inject/steer IDs!)
    return [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: `Turn step ${callIdx} done.` },
      { type: 'block-end', index: 0, block: { type: 'text', text: `Turn step ${callIdx} done.` } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ];
  });

  const ctx = new Context();
  try {
    const forks = [
      ctx.plugin(SessionProjectionRegistry),
      ctx.plugin(SessionStore),
      ctx.plugin(jsonlPersistence, { root: sessionsDir }),
      ctx.plugin(LocalFileSystem),
      ctx.plugin(SystemPrompt),
      ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspaceDir }),
      ctx.plugin(AgentRegistry),
      ctx.plugin(ToolsService),
      ctx.plugin(dshToolExecutorNative),
      ctx.plugin(LlmRuntime),
      ctx.plugin(AgentLoop, { agents: [] }),
      ctx.plugin(dshToolFs, { applyPatch: true }),
      ctx.plugin(dshToolStrReplaceEditor),
      ctx.plugin(nativePlugin),
    ];

    await Promise.all(forks);
    ctx.llm.registerAdapter(['mock'], scripted);

    const agent = await ctx.agentLoop.create('aes-session', {
      provider: 'mock',
      model: 'mock-model',
    }, { cwd: workspaceDir });

    // Confirm SessionStart initialized state in workspaceDir (not process.cwd!) and injected a message with valid unique id
    assert.ok(fs.existsSync(path.join(workspaceDir, '.spec2rtl', 'state.json')));
    assert.equal(agent.inbox.nextStep.length, 1);
    assert.ok(typeof agent.inbox.nextStep[0].id === 'string' && agent.inbox.nextStep[0].id.length > 0);
    assert.equal(agent.inbox.nextStep[0].source?.kind, 'spec2rtl-workflow');

    // Enqueue user prompt via followup() while SessionStart inject() is in inbox -> proves unique randomUUID() avoids "message undefined is already pending"!
    agent.followup({
      id: 'user-msg-1',
      role: 'user',
      content: [{ type: 'text', text: 'Implement AES from "C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf"' }],
      source: { kind: 'user' },
    });

    await waitUntil(() => llmCallCount >= 6 && agent.phase.kind === 'idle', 8000);

    const toolResults = agent.session
      .snapshotEvents()
      .filter((e) => e.type === 'tool/result')
      .map((e) => ({
        callId: e.data.message.toolCallId,
        isError: e.data.message.isError,
        text: e.data.message.content.map((c) => c.text).join(''),
      }));

    // Check side effects inside real workspaceDir
    assert.equal(fs.existsSync(path.join(workspaceDir, 'src', 'sub_bytes.cpp')), false, 'Stage 1 blocked C++ write');
    assert.ok(fs.existsSync(path.join(workspaceDir, '.spec2rtl', 'summaries.md')), `toolResults=${JSON.stringify(toolResults)}`);
    assert.ok(fs.existsSync(path.join(workspaceDir, '.spec2rtl', 'pseudocode', 'SubBytes.md')), `toolResults=${JSON.stringify(toolResults)}`);
    assert.ok(fs.existsSync(path.join(workspaceDir, 'src', 'sub_bytes.py')), `toolResults=${JSON.stringify(toolResults)}`);

    const st = loadState(workspaceDir);
    assert.equal(st.spec_path, 'C:\\Users\\24110\\Downloads\\2506.13905v2 (1).pdf');
    assert.equal(st.phase, PHASES.CODING);
    assert.equal(st.reflection.awaiting_human, true, 'Stop guard escalated cleanly after max_stop_blocks');
    assert.equal(st.subfunctions[0].pseudocode_verified, true);
    assert.equal(st.subfunctions[0].python_path, 'src/sub_bytes.py');

    // Already extracted toolResults above before side-effect assertions

    const blockedCpp = toolResults.find((r) => r.callId === 'tc_blocked_cpp');
    assert.equal(blockedCpp.isError, true);
    assert.match(blockedCpp.text, /Stage 1 Gate/i);

    const viewSre = toolResults.find((r) => r.callId === 'tc_view_sre');
    assert.equal(viewSre.isError, false);
    assert.match(viewSre.text, /SubBytes/);

    const badPlan = toolResults.find((r) => r.callId === 'tc_bad_plan');
    assert.equal(badPlan.isError, true);
    assert.match(badPlan.text, /Validation Failed/i);

    const pyPatch = toolResults.find((r) => r.callId === 'tc_py_patch');
    assert.equal(pyPatch.isError, false);

    // Also verify multiple consecutive SessionStart / Stop / Subagent injects keep distinct UUID ids in real ReactLoopAgent
    const subChild = await ctx.agentLoop.create('aes-subagent', {
      provider: 'mock',
      model: 'mock-model',
    }, { cwd: workspaceDir });
    await ctx.serial('subagent/start', { id: subChild.id, runId: 'sub-run-1' });
    assert.equal(subChild.inbox.nextStep.length, 2, 'Subagent should hold SessionStart + SubagentStart with unique ids');
    assert.notEqual(subChild.inbox.nextStep[0].id, subChild.inbox.nextStep[1].id);
    await ctx.serial('subagent/end', { id: subChild.id, runId: 'sub-run-1' });
  } finally {
    await ctx.fiber?._unload?.()?.catch?.(() => {});
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
