import fs from 'node:fs';
import { config } from '../src/config.mjs';

const file = process.env.ZCODE_RUNTIME_PATH || config.runtimePath;
if (!file) {
  console.error('ZCode runtime not found; set ZCODE_RUNTIME_PATH');
  process.exit(1);
}
const s = fs.readFileSync(file, 'utf8');
const patterns = process.argv.slice(2);
for (const pat of patterns) {
  const re = new RegExp(pat, 'g');
  let m, n = 0;
  while ((m = re.exec(s)) && n < 6) {
    console.log('===', pat, '@', m.index);
    console.log(JSON.stringify(s.slice(m.index - 100, m.index + 350)));
    n++;
  }
  if (n === 0) console.log('===', pat, 'NOT FOUND');
}