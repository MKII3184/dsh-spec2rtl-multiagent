/**
 * Lightweight role-prompt consumer plugin for @deepseek-ai/dsh-agent-preset.
 * Consumes `ctx.systemPrompt.section` cleanly without publishing any root Service,
 * so PresetTree service-leak validation always passes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

function resolveSchemastery() {
  const candidates = [
    import.meta.url,
    new URL('../../node_modules/@deepseek-ai/dsh-base/package.json', import.meta.url).href,
    process.env.DSH_ROOT ? path.join(process.env.DSH_ROOT, 'node_modules/@deepseek-ai/dsh-base/package.json') : '',
    'D:/deepseek-harness/node_modules/@deepseek-ai/dsh-base/package.json',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (c.startsWith('file://') || fs.existsSync(c)) {
        const req = createRequire(c);
        return req('@deepseek-ai/schemastery').default ?? req('@deepseek-ai/schemastery');
      }
    } catch {
      // Try next resolution root
    }
  }
  throw new Error('Cannot resolve @deepseek-ai/schemastery; install @deepseek-ai/dsh or set DSH_ROOT');
}

const z = resolveSchemastery();

export const name = 'spec2rtl-role-preset';
export const inject = ['systemPrompt'];

export const Config = z.object({
  role: z.string().required(),
  instructions: z.string().required(),
  order: z.number().default(120),
});

export function apply(ctx, config) {
  ctx.systemPrompt.section({
    name: `spec2rtl:role:${config.role}`,
    order: config.order ?? 120,
    interpolate: false,
    text: config.instructions,
  });
}
