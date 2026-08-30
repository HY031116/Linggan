// styles.css 代码统计：transition 简写 bug / 字号散布 / 间距散布 / z-index / rgba
const fs = require('fs');
const css = fs.readFileSync('src/renderer/styles.css', 'utf8');
const lines = css.split('\n');

// 1. transition 简写 bug：属性行逗号分隔但时长只在最后一个属性后
let brokenTransitions = [];
lines.forEach((line, i) => {
  const m = line.match(/transition:\s*(.+)/);
  if (!m) return;
  const val = m[1].replace(/;.*$/, '').trim();
  // 正确形式：每个属性都带 duration。坏形式：duration 只出现一次且前面有逗号分隔的多属性
  const durationCount = (val.match(/\d+m?s\b/g) || []).length;
  const propCount = val.split(',').length;
  if (propCount >= 2 && durationCount < propCount) {
    brokenTransitions.push({ line: i + 1, val: val.slice(0, 90) });
  }
});
console.log('== broken transition shorthand:', brokenTransitions.length);
brokenTransitions.slice(0, 8).forEach((t) => console.log('  ', t.line, t.val));

// 2. font-size 散布
const fsizes = {};
for (const m of css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)) {
  fsizes[m[1]] = (fsizes[m[1]] || 0) + 1;
}
console.log('== raw px font-size:', JSON.stringify(fsizes));

// 3. z-index 散布
const zs = {};
for (const m of css.matchAll(/z-index:\s*([^;]+);/g)) {
  const v = m[1].trim();
  zs[v] = (zs[v] || 0) + 1;
}
console.log('== z-index:', JSON.stringify(zs));

// 4. rgba 出现在 :root 之外
const rootEnd = css.indexOf('}', css.indexOf(':root')) ;
const rootBlockEnd = css.slice(css.indexOf(':root')).search(/\n\}/) + css.indexOf(':root');
const afterRoot = css.slice(rootBlockEnd);
const rgbaOutside = (afterRoot.match(/rgba?\(/g) || []).length;
console.log('== rgba() outside :root:', rgbaOutside);

// 5. 行高散布
const lhs = {};
for (const m of css.matchAll(/line-height:\s*([\d.]+)\s*;/g)) {
  lhs[m[1]] = (lhs[m[1]] || 0) + 1;
}
console.log('== unitless line-height:', JSON.stringify(lhs));

// 6. .btn-sm 独立类是否有定义
console.log('== standalone .btn-sm rule:', /^\.btn-sm\s*\{/m.test(css));
// 7. padding 1-3px 值
const pads = {};
for (const m of css.matchAll(/padding:\s*([^;]+);/g)) {
  for (const p of m[1].matchAll(/\b(\d+)px\b/g)) {
    if (+p[1] <= 7) pads[p[1]] = (pads[p[1]] || 0) + 1;
  }
}
console.log('== small padding values:', JSON.stringify(pads));
