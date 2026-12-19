import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config, adapterCredentialsPath, adapterCredentialSecretPath, jobsDir } from './config.mjs';
import { adapterProviderConfigPath } from './init.mjs';
import { validateStopSignals } from './jobs.mjs';

const TESTED_RUNTIME = '0.18.4';

function run(cmd, args, { shell = false, timeout = 30000 } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell, timeout, windowsHide: true });
  return { ok: r.status === 0, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim(), status: r.status };
}

function qwenArgs(extra) {
  return config.qwen.nodeArgs ? [...config.qwen.nodeArgs, ...extra] : extra;
}

function qwenCmd() {
  return config.qwen.nodeArgs ? config.nodeBin : config.qwen.bin;
}

function dirBytes(dir, uniqueOnly = false) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(p, uniqueOnly);
    else {
      try {
        const st = fs.statSync(p);
        if (!uniqueOnly || st.nlink === 1) total += st.size;
      } catch { /* skip */ }
    }
  }
  return total;
}

const BROAD_SIDS = /;;;(?:WD|AU|BU)\)|S-1-1-0|S-1-5-11|S-1-5-32-545/;

export function credentialsAclStatus(file) {
  const tmp = path.join(os.tmpdir(), `zca-acl-${process.pid}-${Date.now()}.sddl`);
  try {
    const save = spawnSync('icacls', [file, '/save', tmp], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (save.status !== 0 || !fs.existsSync(tmp)) return { status: 'warn', detail: 'icacls /save failed' };
    const buf = fs.readFileSync(tmp);
    const sddl = buf.length > 1 && buf[1] === 0 ? buf.toString('utf16le') : buf.toString('utf8');
    if (BROAD_SIDS.test(sddl)) {
      return { status: 'warn', detail: 'credentials readable by broad groups (Everyone/Authenticated Users/Users) — ACL hardening applies on next zcode run' };
    }
    return { status: 'ok', detail: 'credentials ACL restricted (SDDL checked by SID)' };
  } catch (e) {
    return { status: 'warn', detail: `ACL check failed: ${e.message}` };
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export function runDoctor() {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  if (!config.runtimePath) {
    add('runtime', 'fail', `not found; looked in: ${config.runtimeCandidates.join('; ')} — set ZCODE_RUNTIME_PATH`);
  } else {
    const v = run(config.nodeBin, [config.runtimePath, '--version'], { timeout: 20000 });
    if (!v.ok) add('runtime', 'fail', `${config.runtimePath} --version failed: ${v.stderr.slice(0, 200)}`);
    else if (v.stdout !== TESTED_RUNTIME) add('runtime', 'warn', `version ${v.stdout} (tested with ${TESTED_RUNTIME}); Desktop update may change CLI contract`);
    else add('runtime', 'ok', `${config.runtimePath} (${v.stdout})`);
  }

  if (!fs.existsSync(adapterProviderConfigPath)) {
    add('provider_config', 'warn', 'missing — run: zcode-adapter init');
  } else {
    try {
      const pc = JSON.parse(fs.readFileSync(adapterProviderConfigPath, 'utf8'));
      const sel = pc.config?.defaultModelSelection;
      if (sel?.providerId && sel?.modelId) add('provider_config', 'ok', `${sel.providerId}/${sel.modelId}`);
      else add('provider_config', 'warn', 'no defaultModelSelection — run: zcode-adapter init --model providerId/modelId');
    } catch (e) {
      add('provider_config', 'fail', `unreadable: ${e.message}`);
    }
  }

  if (!fs.existsSync(adapterCredentialsPath)) {
    add('login', 'warn', 'no credentials — run: zcode-adapter login zai');
  } else {
    try {
      const keys = Object.keys(JSON.parse(fs.readFileSync(adapterCredentialsPath, 'utf8')));
      const loggedIn = keys.some((k) => k.startsWith('account-provider:') && k.endsWith(':identity'));
      if (loggedIn) add('login', 'ok', 'CLI account credentials present');
      else add('login', 'warn', 'credentials file exists but no account identity — run: zcode-adapter login zai');
    } catch (e) {
      add('login', 'fail', `credentials unreadable: ${e.message}`);
    }
  }

  if (fs.existsSync(adapterCredentialSecretPath)) add('credential_secret', 'ok', adapterCredentialSecretPath);
  else add('credential_secret', 'warn', 'missing — will be generated on first run');

  const qv = run(qwenCmd(), qwenArgs(['--version']), { shell: !config.qwen.nodeArgs && config.qwen.shell, timeout: 30000 });
  if (qv.ok) add('qwen_cli', 'ok', `${qwenCmd()} ${qv.stdout.split('\n').pop()}`);
  else add('qwen_cli', 'warn', `qwen --version failed (reverse direction unavailable): ${qv.stderr.slice(0, 150)}`);

  try {
    const dir = jobsDir();
    const count = fs.readdirSync(dir).length;
    const unique = dirBytes(dir, true);
    const mb = (unique / 1024 / 1024).toFixed(1);
    if (unique > 100 * 1024 * 1024) add('jobs_state', 'warn', `${count} jobs, ${mb} MB unique — run: zcode-adapter prune --older-than 7d`);
    else add('jobs_state', 'ok', `${count} jobs, ${mb} MB unique (hardlinked cache excluded)`);
  } catch (e) {
    add('jobs_state', 'fail', e.message);
  }

  const repoRoot = path.resolve(config.stateDir, '..');
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    const targets = [adapterCredentialsPath, adapterCredentialSecretPath, adapterProviderConfigPath];
    const ignored = targets.every((t) => spawnSync('git', ['check-ignore', '-q', t], { cwd: repoRoot, windowsHide: true }).status === 0);
    if (ignored) add('gitignore', 'ok', 'credentials/secret/provider config are git-ignored');
    else add('gitignore', 'fail', 'sensitive state files are NOT git-ignored — fix .gitignore before committing');
  } else {
    add('gitignore', 'ok', 'no git repo here (state files not tracked)');
  }

  if (process.platform === 'win32' && fs.existsSync(adapterCredentialsPath)) {
    const acl = credentialsAclStatus(adapterCredentialsPath);
    add('credentials_acl', acl.status, acl.detail);
  }

  const ml = run(qwenCmd(), qwenArgs(['mcp', 'list']), { shell: !config.qwen.nodeArgs && config.qwen.shell, timeout: 40000 });
  if (ml.ok) {
    const line = ml.stdout.split('\n').find((l) => l.includes('zcode-adapter'));
    if (!line) add('qwen_mcp', 'warn', 'zcode-adapter not configured for this project (copy .qwen/settings.json mcpServers)');
    else if (/Connected/i.test(line)) add('qwen_mcp', 'ok', 'zcode-adapter connected');
    else if (/Pending approval/i.test(line)) add('qwen_mcp', 'warn', 'pending approval — run: qwen mcp approve zcode-adapter');
    else add('qwen_mcp', 'warn', line.trim().slice(0, 150));
  } else {
    add('qwen_mcp', 'warn', 'qwen mcp list failed');
  }

  const badSignals = validateStopSignals(false);
  if (badSignals.length) add('stop_signals', 'warn', `ZCODE_ADAPTER_STOP_SIGNALS has unknown signals (${badSignals.join(',')}); default ladder sigterm,sigkill is used`);
  else add('stop_signals', 'ok', process.env.ZCODE_ADAPTER_STOP_SIGNALS || 'sigterm,sigkill (default)');

  const ok = !checks.some((c) => c.status === 'fail');
  return { ok, checks };
}