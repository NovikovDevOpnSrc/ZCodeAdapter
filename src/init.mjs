import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { config } from './config.mjs';

export const adapterProviderConfigPath = path.join(config.stateDir, 'provider_config.json');

export function initProviderConfig({ model } = {}) {
  const desktopPath = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  let base = { schemaVersion: 1, config: {} };
  if (fs.existsSync(desktopPath)) {
    base = JSON.parse(fs.readFileSync(desktopPath, 'utf8'));
  }
  base.config ||= {};

  let selection = null;
  if (model) {
    const idx = model.lastIndexOf('/');
    if (idx <= 0) throw new Error('--model must be providerId/modelId, e.g. account:zai-start-plan/GLM-5.3-Flash');
    selection = { providerId: model.slice(0, idx), modelId: model.slice(idx + 1) };
  } else if (base.config.defaultModelSelection) {
    selection = base.config.defaultModelSelection;
  } else {
    const rules = base.config.modelConfigRules?.providerModelRules || [];
    const enabled = rules.find((r) => r.config?.enabled !== false);
    if (enabled) selection = { providerId: enabled.providerId, modelId: enabled.modelId };
  }
  if (!selection) {
    throw new Error('No model found. Pass --model providerId/modelId (see Desktop provider_config.json).');
  }
  base.config.defaultModelSelection = selection;

  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.writeFileSync(adapterProviderConfigPath, JSON.stringify(base, null, 2));
  return { provider_config: adapterProviderConfigPath, defaultModelSelection: selection };
}