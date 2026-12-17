#!/usr/bin/env node
// Helper for cross-process tests: start one async ZCode job and exit immediately.
import { startZcode } from '../src/agents.mjs';
const r = startZcode({ prompt: process.argv[2] || 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000 });
console.log(JSON.stringify(r));