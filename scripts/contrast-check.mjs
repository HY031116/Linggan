// WCAG 2.x 对比度实测：计算 styles.css 令牌关键前景/背景对的对比率
// 用法: node scripts/contrast-check.mjs

const S = {
  bgPrimary: [0x1a, 0x15, 0x10],
  bgSecondary: [0x22, 0x1c, 0x16],
  bgTertiary: [0x2b, 0x24, 0x1d],
  bgElevated: [0x35, 0x2c, 0x23],
  bgHover: [0x3a, 0x31, 0x26],
  noteBg: [0xf2, 0xe8, 0xd5],
  codeBg: [0x15, 0x10, 0x0c],
  accent: [0xd4, 0xa8, 0x53],
  error: [0xa8, 0x4a, 0x4a],
  errorLight: [0xc9, 0x6e, 0x6e],
  success: [0x7a, 0x9b, 0x5a],
  warning: [0xc9, 0x94, 0x4a],
};

const F = {
  textPrimary: [0xe8, 0xdf, 0xd0],
  textSecondary: [0xa8, 0x98, 0x80],
  textTertiary: [0x9c, 0x8b, 0x72],
  onAccent: [0x1a, 0x15, 0x10],
  textLink: [0xb8, 0x94, 0x60],
  neutral: [0x94, 0x84, 0x6f],
  reasoningAccent: [0x8a, 0x92, 0xb4],
  noteText: [0x2c, 0x25, 0x20],
  noteTextSecondary: [0x6b, 0x5d, 0x4d],
  codeText: [0xd8, 0xcc, 0xb8],
};

// rgba 合成：fg alpha 叠加在 bg 上
function composite(fg, alpha, bg) {
  return fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));
}

function lum([r, g, b]) {
  const a = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
}

function ratio(fg, bg) {
  const l1 = lum(fg);
  const l2 = lum(bg);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

const rows = [];
function check(name, fg, bg, opts = {}) {
  const r = ratio(fg, bg);
  const isLarge = opts.large || false;
  const isUI = opts.ui || false;
  const threshold = isUI ? 3 : isLarge ? 3 : 4.5;
  const pass = r >= threshold;
  rows.push({ name, r: r.toFixed(2), threshold, pass: pass ? 'PASS' : 'FAIL' });
}

// 文字对比（4.5:1，大字 3:1）
check('text-primary / bg-primary', F.textPrimary, S.bgPrimary);
check('text-primary / bg-elevated', F.textPrimary, S.bgElevated);
check('text-secondary / bg-primary', F.textSecondary, S.bgPrimary);
check('text-secondary / bg-secondary', F.textSecondary, S.bgSecondary);
check('text-secondary / bg-elevated', F.textSecondary, S.bgElevated);
check('text-secondary / bg-hover(hover态)', F.textSecondary, S.bgHover);
check('text-tertiary / bg-primary', F.textTertiary, S.bgPrimary);
check('text-tertiary / bg-secondary', F.textTertiary, S.bgSecondary);
check('text-tertiary / bg-tertiary', F.textTertiary, S.bgTertiary);
check('text-tertiary / bg-hover(btn hover)', F.textTertiary, S.bgHover);
check('text-accent(链接) / bg-primary', S.accent, S.bgPrimary);
check('text-link / bg-primary', F.textLink, S.bgPrimary);
check('on-accent(btn-primary文字) / accent', F.onAccent, S.accent);
check('on-error(btn-danger文字) / error', [0xf2, 0xe8, 0xd5], S.error);
check('on-error / error-hover', [0xf2, 0xe8, 0xd5], [0x8f, 0x3f, 0x3f]);
check('warning / bg-secondary', S.warning, S.bgSecondary);
check('success / bg-secondary', S.success, S.bgSecondary);
check('error-text / bg-secondary(删除菜单项)', S.errorLight, S.bgSecondary);
check('error-light / bg-secondary(hover)', S.errorLight, S.bgSecondary);
check('neutral / bg-secondary', F.neutral, S.bgSecondary);
check('code-text / code-bg', F.codeText, S.codeBg);
check('note-text / note-bg', F.noteText, S.noteBg);
check('note-text-secondary / note-bg', F.noteTextSecondary, S.noteBg);

// 合成背景（rgba token 落在 bg-secondary 上的实际效果）
const accentBgOnSecondary = composite(S.accent, 0.08, S.bgSecondary);
const reasoningBgOnPrimary = composite(F.reasoningAccent, 0.07, S.bgPrimary);
check('text-accent / accent-bg(8% on secondary)', S.accent, accentBgOnSecondary);
check('text-secondary / accent-bg(8% on secondary)', F.textSecondary, accentBgOnSecondary);
check('reasoning-accent / reasoning-bg(7% on primary)', F.reasoningAccent, reasoningBgOnPrimary);

// 识图模型选择模态（.modal 底为 bg-elevated，列表项为 bg-secondary，2026-09-18）
check('text-secondary / bg-elevated(模态正文与空态)', F.textSecondary, S.bgElevated);
check('text-primary / bg-secondary(模型选项行)', F.textPrimary, S.bgSecondary);
check('text-tertiary(视觉标识标签) / bg-secondary', F.textTertiary, S.bgSecondary);
check('text-primary / accent-bg(当前模型选中)', F.textPrimary, accentBgOnSecondary);

// UI 组件 3:1（边框/图标/焦点环）
check('accent(focus环) / bg-primary', S.accent, S.bgPrimary, { ui: true });
check('border / bg-primary', [0x3d, 0x31, 0x28], S.bgPrimary, { ui: true });
check('border-subtle / bg-secondary', [0x30, 0x27, 0x1f], S.bgSecondary, { ui: true });
check('text-tertiary(图标) / bg-primary', F.textTertiary, S.bgPrimary, { ui: true });

console.log('pair'.padEnd(46), 'ratio  need  verdict');
console.log('-'.repeat(76));
for (const r of rows) {
  console.log(r.name.padEnd(46), String(r.r).padStart(5), String(r.threshold).padStart(4), '  ' + r.pass);
}
const fail = rows.filter((r) => r.pass === 'FAIL');
console.log('-'.repeat(76));
console.log(`total ${rows.length}, FAIL ${fail.length}`);
