// styles.css 花括号深度扫描：定位吞掉 .btn-primary 规则的未闭合块
const fs = require('fs');
const src = fs.readFileSync('src/renderer/styles.css', 'utf8').split('\n');
let depth = 0;
const stack = [];
let inComment = false;
let inString = null;
let reported = false;
for (let i = 0; i < src.length; i++) {
  const line = src[i];
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    const next = line[j + 1];
    if (inComment) {
      if (ch === '*' && next === '/') { inComment = false; j++; }
      continue;
    }
    if (inString) {
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '/' && next === '*') { inComment = true; j++; continue; }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '{') { depth++; stack.push(i + 1); }
    if (ch === '}') {
      depth--;
      stack.pop();
      if (depth < 0) {
        console.log('EXTRA } at line', i + 1);
        depth = 0;
        stack.length = 0;
      }
    }
  }
  if ((i + 1) % 200 === 0 && depth !== 0 && !reported) {
    // 只报告持续的深度异常
  }
  if (i + 1 >= 3420 && i + 1 <= 3470) {
    console.log('line', i + 1, 'depth', depth, 'openFrom', JSON.stringify(stack));
  }
}
console.log('final depth', depth);
