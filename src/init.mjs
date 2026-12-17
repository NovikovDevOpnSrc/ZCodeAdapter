import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { config } from './config.mjs';

export const adapterProviderConfigPath = path.join(config.stateDir, 'provider_config.json');

export function parseModelSelection(model) {
  let s = model;
  let level = null;
  const d = s.lastIndexOf('$');
  if (d > 0) {
    level = s.slice(d + 1);
    s = s.slice(0, d);
  }
  const idx = s.lastIndexOf('/');
  if (idx <= 0) throw new Error('model must be providerId/modelId[$level], e.g. account:zai-individual-coding-plan/GLM-5.3-Flash$low');
  const sel = { providerId: s.slice(0, idx), modelId: s.slice(idx + 1) };
  if (level) sel.options = { reasoningLevel: level };
  return sel;
}

let cachedModelRules = null;

function builtinModelRules() {
  if (cachedModelRules) return cachedModelRules;
  const runtime = config.runtimePath;
  if (!runtime) return [];
  const candidates = [
    path.join(path.dirname(runtime), 'provider', 'zcode-builtin.json'),
    path.join(path.dirname(runtime), '..', 'config', 'provider', 'zcode-builtin.json'),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      cachedModelRules = JSON.parse(fs.readFileSync(p, 'utf8')).config?.modelConfigRules?.modelRules || [];
      return cachedModelRules;
    } catch {
      return [];
    }
  }
  return [];
}

export function reasoningValues(modelId) {
  let values = null;
  for (const rule of builtinModelRules()) {
    let re;
    try { re = new RegExp(`^(?:${rule.modelMatch})$`, 'i'); } catch { continue; }
    if (!re.test(modelId)) continue;
    const v = rule.config?.optionSpecs?.reasoningLevel?.values;
    if (Array.isArray(v) && v.length) values = v;
  }
  return values;
}

export function withReasoning(selection) {
  const values = reasoningValues(selection.modelId);
  const base = { providerId: selection.providerId, modelId: selection.modelId };
  if (!values) return base;
  const requested = selection.options?.reasoningLevel;
  if (requested && !values.includes(requested)) {
    throw new Error(`unknown reasoningLevel '${requested}' for ${selection.modelId}; allowed: ${values.join('|')}`);
  }
  const level = requested || values[0];
  return { ...base, options: { reasoningLevel: level } };
}

function readBaseProviderConfig() {
  const desktopPath = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  let base = { schemaVersion: 1, config: {} };
  if (fs.existsSync(adapterProviderConfigPath)) {
    base = JSON.parse(fs.readFileSync(adapterProviderConfigPath, 'utf8'));
  } else if (fs.existsSync(desktopPath)) {
    base = JSON.parse(fs.readFileSync(desktopPath, 'utf8'));
  }
  base.config ||= {};
  return base;
}

export function writeJobProviderConfig(jobDir, model) {
  const base = readBaseProviderConfig();
  base.config.defaultModelSelection = withReasoning(parseModelSelection(model));
  const file = path.join(jobDir, 'provider_config.json');
  fs.writeFileSync(file, JSON.stringify(base, null, 2));
  return file;
}

export function initProviderConfig({ model } = {}) {
  const base = readBaseProviderConfig();

  let selection = null;
  if (model) {
    selection = parseModelSelection(model);
  } else if (base.config.defaultModelSelection) {
    selection = base.config.defaultModelSelection;
  } else {
    const rules = base.config.modelConfigRules?.providerModelRules || [];
    const enabled = rules.find((r) => r.config?.enabled !== false);
    if (enabled) selection = { providerId: enabled.providerId, modelId: enabled.modelId };
  }
  if (!selection) {
    throw new Error('No model found. Pass --model providerId/modelId[$level] (see Desktop provider_config.json).');
  }
  base.config.defaultModelSelection = withReasoning(selection);

  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(adapterProviderConfigPath, JSON.stringify(base, null, 2));
  return { provider_config: adapterProviderConfigPath, defaultModelSelection: base.config.defaultModelSelection };
}