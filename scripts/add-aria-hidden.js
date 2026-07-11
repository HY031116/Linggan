const fs = require('fs');
const path = require('path');

const files = [
  'src/renderer/index.html',
  'src/renderer/document.js',
  'src/renderer/ui.js',
  'src/renderer/chat.js',
  'src/renderer/selection-edit.js',
];

for (const f of files) {
  const fullPath = path.resolve(f);
  const content = fs.readFileSync(fullPath, 'utf8');
  const newContent = content.replace(/<i\s+data-lucide=/g, '<i aria-hidden="true" data-lucide=');
  if (content !== newContent) {
    fs.writeFileSync(fullPath, newContent);
    console.log('updated', f);
  } else {
    console.log('no change', f);
  }
}
