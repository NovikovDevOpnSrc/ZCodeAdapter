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

const MAX_REVIEW_FILES = 200;

function gitOut(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = (e.stderr || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${stderr || e.message}`);
  }
}

function parsePorcelainZ(raw) {
  const files = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    const p = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++; // skip rename/copy source path
    if (p) files.push(p);
  }
  return files;
}

export function changedFiles(cwd, baseRef) {
  let files;
  if (baseRef != null && baseRef !== '') {
    if (String(baseRef).startsWith('-')) {
      throw new Error(`base_ref must not start with '-' (got ${JSON.stringify(baseRef)}); pass a branch or commit`);
    }
    const sha = gitOut(cwd, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).trim();
    files = gitOut(cwd, ['diff', '--name-only', sha]).split('\n').map((s) => s.trim()).filter(Boolean);
  } else {
    const raw = gitOut(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    files = parsePorcelainZ(raw);
  }
  if (!files.length) {
    throw new Error('no changes to review: working tree is clean relative to HEAD; pass base_ref (branch or commit) to review a committed range');
  }
  return files;
}

export function buildPresetPrompt(opts, cwd) {
  const preset = opts.preset;
  if (!PRESETS.includes(preset)) throw new Error(`preset must be one of ${PRESETS.join('|')}`);
  const all = changedFiles(cwd, opts.base_ref);
  const truncated = all.length > MAX_REVIEW_FILES;
  const files = all.slice(0, MAX_REVIEW_FILES);
  const base = (opts.base_ref != null && opts.base_ref !== '')
    ? String(opts.base_ref)
    : 'uncommitted changes relative to HEAD';
  const tplPath = path.join(adapterRoot, 'presets', `${preset.replace(/_/g, '-')}.md`);
  const tpl = fs.readFileSync(tplPath, 'utf8');
  const fileList = files.map((f) => `- ${f}`).join('\n') + (truncated ? `\n… (${all.length - MAX_REVIEW_FILES} more files truncated)` : '');
  // prompt has priority over prompt_file when both are given.
  let scopeText = opts.prompt;
  if (scopeText == null || !/\S/.test(scopeText)) {
    if (opts.prompt_file) {
      if (!fs.existsSync(opts.prompt_file)) throw new Error(`prompt_file not found: ${opts.prompt_file}`);
      try { scopeText = fs.readFileSync(opts.prompt_file, 'utf8'); }
      catch (e) { throw new Error(`prompt_file not readable: ${opts.prompt_file} (${e.code || e.message})`); }
    }
  }
  const scope = (scopeText && scopeText.trim()) || '(no extra focus; review the whole change)';
  const prompt = tpl
    .replace('{{FILES}}', () => fileList)
    .replace('{{SCOPE}}', () => scope)
    .replace('{{BASE}}', () => base);
  return { prompt, files, truncated, total: all.length };
}

export function schemaInstruction(schema) {
  return `\n\nRespond with a single JSON object matching this JSON Schema. No prose, no markdown fence, just the JSON:\n${JSON.stringify(schema)}`;
}

export function validateMaxTokens(v) {
  if (v == null) return null;
  if (!Number.isInteger(v) || v < 1000) throw new Error('max_tokens must be an integer >= 1000');
  return v;
}