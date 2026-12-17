import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const adapterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

const runtimeCandidates = [
  process.env.ZCODE_RUNTIME_PATH,
  process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ZCode', 'resources', 'glm', 'zcode.cjs')
    : null,
  path.join(os.homedir(), '.zcode', 'runtime', 'zcode.cjs'),
].filter(Boolean);

function resolveQwenCli() {
  if (process.env.QWEN_BIN) {
    const bin = process.env.QWEN_BIN;
    return { bin, shell: process.platform === 'win32' && !bin.toLowerCase().endsWith('.exe') };
  }
  if (process.platform === 'win32') {
    try {
      const lines = execFileSync('where', ['qwen'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
        .split('\n').map((s) => s.trim()).filter(Boolean);
      const cmd = lines.find((l) => l.toLowerCase().endsWith('.cmd'));
      if (cmd) {
        const text = fs.readFileSync(cmd, 'utf8');
        const m = text.match(/"%dp0%\\([^"]+\.js)"/i) || text.match(/"%~dp0([^"]+\.js)"/i);
        if (m) {
          const js = path.join(path.dirname(cmd), m[1]);
          if (fs.existsSync(js)) return { nodeArgs: [js] };
        }
      }
    } catch { /* fall through to PATH lookup */ }
  }
  return { bin: 'qwen', shell: false };
}

export const config = {
  runtimePath: firstExisting(runtimeCandidates),
  runtimeCandidates,
  nodeBin: process.env.ZCODE_NODE || process.execPath,
  qwen: resolveQwenCli(),
  stateDir: process.env.ZCODE_ADAPTER_STATE || path.join(adapterRoot, '.zcode-adapter'),
  defaultMode: process.env.ZCODE_ADAPTER_MODE || 'yolo',
  defaultApprovalMode: process.env.QWEN_ADAPTER_APPROVAL_MODE || 'auto',
  defaultTimeoutMs: Number(process.env.ZCODE_ADAPTER_TIMEOUT_MS || 10 * 60 * 1000),
  summaryChars: Number(process.env.ZCODE_ADAPTER_SUMMARY_CHARS || 2000),
  defaultWorkspace: process.env.ZCODE_ADAPTER_WORKSPACE || process.cwd(),
};

export function jobsDir() {
  const dir = path.join(config.stateDir, 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function requireRuntime() {
  if (!config.runtimePath) {
    throw new Error(
      `ZCode runtime not found. Looked in: ${config.runtimeCandidates.join('; ')}. ` +
      'Install ZCode Desktop or set ZCODE_RUNTIME_PATH to zcode.cjs.'
    );
  }
  return config.runtimePath;
}

export const adapterCredentialsPath = path.join(config.stateDir, 'credentials.json');
export const adapterCredentialSecretPath = path.join(config.stateDir, 'credential-secret');

let stateAclApplied = false;

function hardenStateDirAcl() {
  if (process.platform !== 'win32' || stateAclApplied) return;
  stateAclApplied = true;
  try {
    fs.mkdirSync(config.stateDir, { recursive: true });
    execFileSync('icacls', [
      config.stateDir, '/inheritance:r', '/grant:r',
      `${os.userInfo().username}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      '/remove', '*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545',
    ], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
  } catch { /* ACL hardening is best-effort */ }
}

function ensureCredentialSecret() {
  const file = process.env.ZCODE_CREDENTIAL_SECRET_FILE || adapterCredentialSecretPath;
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  hardenStateDirAcl();
  return file;
}

export function zcodeProviderEnv() {
  const runtime = config.runtimePath;
  const builtin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || (runtime && firstExisting([
    path.join(path.dirname(runtime), 'provider', 'zcode-builtin.json'),
    path.join(path.dirname(runtime), '..', 'config', 'provider', 'zcode-builtin.json'),
  ]));
  const personal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || firstExisting([
    path.join(config.stateDir, 'provider_config.json'),
    path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json'),
    path.join(os.homedir(), '.zcode', 'cli', 'provider_config.json'),
  ]);
  const env = {};
  if (builtin && personal) {
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal;
  }
  env.ZCODE_CREDENTIALS_FILE = process.env.ZCODE_CREDENTIALS_FILE || adapterCredentialsPath;
  env.ZCODE_CREDENTIAL_SECRET_FILE = ensureCredentialSecret();
  return env;
}