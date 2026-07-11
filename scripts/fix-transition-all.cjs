const fs = require('fs');
const path = require('path');

const filePath = path.resolve('src/renderer/styles.css');
let content = fs.readFileSync(filePath, 'utf8');

const explicit = 'color, background-color, border-color, box-shadow, opacity, transform';

// 替换 transition: all ... 为显式属性集合
content = content.replace(/transition:\s*all\s+(var\(--[\w-]+\)|[\d.]+(?:ms|s)\s+[\w-]+(?:\s+[\w-(,)]+)?)/g, (match, timing) => {
  return `transition: ${explicit} ${timing}`;
});

fs.writeFileSync(filePath, content);
console.log('done');
