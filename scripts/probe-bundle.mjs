import fs from 'node:fs';
const s = fs.readFileSync('C:/Program Files/ZCode/resources/glm/zcode.cjs', 'utf8');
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