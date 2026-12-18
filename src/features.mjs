import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { adapterRoot } from './config.mjs';

export const PRESETS = ['review', 'adversarial_review'];
export const REVIEW_SCHEMA = {
  type: 'object',
  required: ['verdict', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'path', 'title', 'detail'],
        properties: {
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          path: { type: 'string' },
          line: { type: 'integer' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
  },
};

function gitOut(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function changedFiles(cwd, baseRef) {
  let files;
  if (baseRef) {
    files = gitOut(cwd, ['diff', '--name-only', baseRef]).split('\n').map((s) => s.trim()).filter(Boolean);
  } else {
    const raw = gitOut(cwd, ['status', '--porcelain']);
    files = raw.split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
  }
  if (!files.length) {
    throw new Error('no changes to review: working tree is clean relative to HEAD; pass base_ref (branch or commit) to review a committed range');
  }
  return files;
}

export function buildPresetPrompt(opts, cwd) {
  const preset = opts.preset;
  if (!PRESETS.includes(preset)) throw new Error(`preset must be one of ${PRESETS.join('|')}`);
  const files = changedFiles(cwd, opts.base_ref);
  const tplPath = path.join(adapterRoot, 'presets', `${preset}.md`);
  const tpl = fs.readFileSync(tplPath, 'utf8');
  const prompt = tpl
    .replace('{{FILES}}', files.map((f) => `- ${f}`).join('\n'))
    .replace('{{SCOPE}}', (opts.prompt && opts.prompt.trim()) || '(no extra focus; review the whole change)');
  return { prompt, files };
}

export function schemaInstruction(schema) {
  return `\n\nRespond with a single JSON object matching this JSON Schema. No prose, no markdown fence, just the JSON:\n${JSON.stringify(schema)}`;
}

export function validateMaxTokens(v) {
  if (v == null) return null;
  if (!Number.isInteger(v) || v < 1000) throw new Error('max_tokens must be an integer >= 1000');
  return v;
}