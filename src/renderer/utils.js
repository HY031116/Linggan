const formatTime = (timestamp) => {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  const now = new Date();
  const diff = now - d;
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  return d.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
};


const escapeHtml = (text) => {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
};


// HTML 属性上下文转义：在 escapeHtml 基础上额外转义 " 和 '
// 用于 title="..."、value="..."、onclick="..." 等属性值
// 与 src/utils/escape.ts 中 escapeHtmlAttr 保持逻辑一致（前端 JS 不参与 TS 编译）
const escapeHtmlAttr = (text) => {
  const str = text == null ? '' : String(text);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};


const toast = (message, type = 'info', duration = 3000) => {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.animation = 'toastOut 0.3s ease forwards';
    setTimeout(() => el.remove(), 300);
  }, duration);
};

const renderer = new marked.Renderer();

renderer.code = function(code, lang) {
  const language = lang && hljs.getLanguage(lang) ? lang : 'text';
  let highlighted;
  try {
    highlighted = window.hljs ? hljs.highlight(code, { language }).value : escapeHtml(code);
  } catch(_) {
    highlighted = window.hljs ? hljs.highlightAuto(code).value : escapeHtml(code);
  }
  const langLabel = language === 'text' ? '' : `<span class="code-lang-label">${escapeHtml(language)}</span>`;
  return `<div class="code-block-wrapper">
    <div class="code-block-header">${langLabel}<button class="code-copy-btn" onclick="copyCodeBlock(this)" title="复制代码"><i data-lucide="copy" class="icon-12"></i></button></div>
    <pre><code class="hljs language-${escapeHtml(language)}">${highlighted}</code></pre>
  </div>`;
};

renderer.table = function(header, body) {
  return `<div class="table-wrapper"><table><thead>${header}</thead><tbody>${body}</tbody></table></div>`;
};

renderer.blockquote = function(quote) {
  return `<blockquote class="doc-blockquote">${quote}</blockquote>`;
};

renderer.hr = function() {
  return `<hr class="doc-divider">`;
};

marked.setOptions({
  breaks: true,
  gfm: true,
  renderer: renderer,
  highlight: function(code, lang) {
    if (window.hljs && lang && hljs.getLanguage(lang)) {
      try { return hljs.highlight(code, { language: lang }).value; } catch(_) {}
    }
    if (window.hljs) {
      try { return hljs.highlightAuto(code).value; } catch(_) {}
    }
    return escapeHtml(code);
  }
});


const RENDERER_DSML_PATTERN = /<\s*[|｜][\s|｜]*DSML[\s\S]*$/i;
const RENDERER_DSML_PREFIX = /<\s*[|｜][\s|｜]*(?:D(?:S(?:M(?:L)?)?)?)?$/i;

const sanitizeDsml = (text) => {
  if (!text) return '';
  return text.replace(RENDERER_DSML_PATTERN, '').trimEnd();
};


// DOMPurify hook：恢复项目自生成的可信按钮 onclick（代码块复制按钮）
// LLM 输出中的恶意 onclick 仍会被默认规则移除
if (window.DOMPurify) {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.classList?.contains('code-copy-btn')) {
      node.setAttribute('onclick', 'copyCodeBlock(this)');
    }
  });
}


// ===== 生图相对引用解析 =====
// generate_image 工具把图片保存到 projects/<projectId>/assets/，文档中以相对路径
// assets/<file> 引用。渲染 Markdown 时把相对引用升级为 file:// 绝对 URL；
// 文件名白名单校验防路径穿越，数据目录或当前项目未知时保持原样。
const ASSET_SRC_RE = /^assets\/[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i;

const resolveAssetSrc = (src) => {
  if (!ASSET_SRC_RE.test(src)) return src;
  const dataPath = window.__dataPath;
  const projectId = typeof state !== 'undefined' ? state.currentProjectId : null;
  if (!dataPath || !projectId) return src;
  const abs =
    dataPath.replace(/\\/g, '/').replace(/\/+$/, '') + '/projects/' + projectId + '/' + src;
  return 'file:///' + encodeURI(abs);
};

const resolveAssetImages = (html) => {
  if (!html || html.indexOf('src="assets/') === -1) return html;
  return html.replace(/(src=")(assets\/[^"]+)(")/g, (match, lead, src, tail) => {
    return lead + resolveAssetSrc(src) + tail;
  });
};

const renderMarkdown = (text) => {
  if (!text) return '';
  try {
    const cleanText = sanitizeDsml(text);
    let html = marked.parse(cleanText);
    html = addHeadingAnchors(html);
    // 防 XSS：LLM 输出可能含 <img onerror> / <svg onload> 等，DOMPurify 统一清理
    if (window.DOMPurify) {
      html = DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
    }
    html = resolveAssetImages(html);
    return html;
  } catch (e) {
    return '<p>' + escapeHtml(sanitizeDsml(text)) + '</p>';
  }
};

function copyCodeBlock(btn) {
  const wrapper = btn.closest('.code-block-wrapper');
  if (!wrapper) return;
  const code = wrapper.querySelector('code');
  if (!code) return;
  const text = code.textContent;
  navigator.clipboard.writeText(text).then(() => {
    const original = btn.innerHTML;
    btn.innerHTML = '<i data-lucide="check" class="icon-12"></i>';
    btn.style.color = 'var(--color-success)';
    if (window.lucide) lucide.createIcons({ nodes: [btn] });
    setTimeout(() => {
      btn.innerHTML = original;
      btn.style.color = '';
      if (window.lucide) lucide.createIcons({ nodes: [btn] });
    }, 1500);
  }).catch(() => {});
}


const addHeadingAnchors = (html) => {
  if (!html) return html;
  const seen = new Set();
  const existingIds = new Set();
  const idExtractRe = /\bid="([^"]*)"/gi;
  let idm;
  while ((idm = idExtractRe.exec(html)) !== null) existingIds.add(idm[1]);
  return html.replace(/<(h[1-6])([^>]*)>(.*?)<\/\1>/gi, (match, tag, attrs, content) => {
    const text = content.replace(/<[^>]+>/g, '').trim();
    if (!text) return match;
    let baseId = text.toLowerCase()
      .replace(/[^\u4e00-\u9fa5a-zA-Z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/^-+|-+$/g, '')
      .substring(0, 60) || 'heading';
    let id = baseId;
    let counter = 1;
    while (seen.has(id) || existingIds.has(id)) {
      id = `${baseId}-${counter++}`;
    }
    seen.add(id);
    const existingClassMatch = attrs.match(/\bclass="([^"]*)"/i);
    const existingClass = existingClassMatch ? existingClassMatch[1].trim() : '';
    const mergedClass = existingClass ? `${existingClass} doc-heading` : 'doc-heading';
    let cleanAttrs = attrs
      .replace(/\bid=["'][^"']*["']/gi, '')
      .replace(/\bclass="[^"]*"/gi, '')
      .trim();
    return `<${tag}${cleanAttrs ? ' ' + cleanAttrs : ''} id="${id}" class="${mergedClass}">${content}<a href="#${id}" class="doc-heading-anchor" aria-label="锚点链接">#</a></${tag}>`;
  });
};


function countWords(text) {
  if (!text) return 0;
  const chinese = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const english = (text.match(/[a-zA-Z0-9]+/g) || []).length;
  return chinese + english;
}


function wrapEditorSelection(editor, before, after, placeholder) {
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const selected = editor.value.substring(start, end);
  const hasSelection = selected.length > 0;
  const text = hasSelection ? selected : (placeholder || '');
  const newText = before + text + after;
  editor.value = editor.value.substring(0, start) + newText + editor.value.substring(end);
  if (hasSelection) {
    editor.selectionStart = start + before.length;
    editor.selectionEnd = start + before.length + text.length;
  } else {
    editor.selectionStart = start + before.length;
    editor.selectionEnd = start + before.length + text.length;
  }
  editor.focus();
  updateEditorStatus();
}


function insertEditorLinePrefix(editor, prefix) {
  const start = editor.selectionStart;
  const lineStart = editor.value.lastIndexOf('\n', start - 1) + 1;
  editor.value = editor.value.substring(0, lineStart) + prefix + editor.value.substring(lineStart);
  editor.selectionStart = editor.selectionEnd = start + prefix.length;
  editor.focus();
  updateEditorStatus();
}


function humanizeError(err, code) {
  if (code === 'VISION_NOT_CONFIGURED') {
    return '尚未配置识图模型。请在「设置 → 识图模型」中选择支持视觉输入和 Function Calling 的模型；图片仍保留在输入区，配置后可直接重试。';
  }
  if (
    code === 'VISION_REQUEST_FAILED' ||
    code === 'VISION_BINDING_FAILED' ||
    code === 'NOT_CONFIGURED'
  ) {
    const detail = escapeHtml(String(err || '识图模型不可用'));
    return `❌ **识图模型请求失败**\n\n${detail}\n\n请检查「设置 → 识图模型」中的供应商凭据、模型名称及视觉/Function Calling 能力。图片仍保留在输入区，修正后可直接重试。`;
  }
  // 匹配顺序敏感：认证(401) → 余额(402) → 限流(429) → 网络 → 模型 → 上下文 → 取消 → 兜底
  // 顺序遵循"具体错误码优先于通用错误词"原则，避免如含 "model" 的 401 错误被误归类
  const msg = String(err || '').toLowerCase();
  if (!msg || msg === 'unknown error' || msg === 'error') {
    return '抱歉，出了点小问题，请检查网络连接后重试。';
  }
  if (msg.includes('api key') || msg.includes('apikey') || msg.includes('401') || msg.includes('unauthorized') || msg.includes('invalid key') || msg.includes('authentication')) {
    return '❌ **当前模型服务商的 API Key 无效或未配置**\n\n请在「设置 → AI 服务」中检查当前服务商的 API Key、Base URL 与账号授权状态。';
  }
  if (msg.includes('402') || msg.includes('insufficient') || msg.includes('balance') || msg.includes('quota') || msg.includes('billing') || msg.includes('充值') || msg.includes('余额')) {
    return '❌ **当前模型服务商的额度或余额不足**\n\n请到该服务商的控制台检查余额、套餐、调用额度和账单状态。';
  }
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests')) {
    return '⏳ **请求太频繁了**\n\n服务器有点忙，请稍等几秒钟再试。';
  }
  if (msg.includes('timeout') || msg.includes('econnaborted') || msg.includes('network') || msg.includes('fetch failed') || msg.includes('enotfound') || msg.includes('econnrefused') || msg.includes('socket')) {
    return '🌐 **网络连接失败**\n\n无法连接到 AI 服务器，请检查你的网络连接后重试。如果使用的是自定义模型地址，请确认地址是否正确。';
  }
  if (msg.includes('model') && (msg.includes('not found') || msg.includes('does not exist') || msg.includes('invalid'))) {
    return '❌ **模型名称无法识别**\n\n请确认模型 ID 与当前服务商、API Base URL 和账号权限相匹配。若模型列表接口不可用，可在设置中手动填写服务商提供的模型 ID。';
  }
  if (msg.includes('context length') || msg.includes('maximum context') || msg.includes('token limit') || msg.includes('too long')) {
    return '📝 **对话太长了**\n\n当前对话内容已超出模型处理上限，建议新建一个对话重新开始，或者发送「/clear」清空当前对话。';
  }
  if (msg.includes('abort') || msg.includes('canceled') || msg.includes('cancelled')) {
    return '已取消生成。';
  }
  return '抱歉，遇到了一个问题：' + escapeHtml(String(err).replace(/^Error:\s*/i, '')) + '\n\n你可以重试，或者检查设置中的 API 配置。';
}


function truncateText(text, maxLen) {
  if (!text) return '';
  const str = String(text);
  return str.length > maxLen ? str.substring(0, maxLen) + '...' : str;
}


/**
 * 抽屉开关公共实现（2026-08-29 评审 P2-5：三个抽屉此前各自复制 ~35 行开关逻辑）
 * openDrawerPanel 先互斥关闭所有面板（M6），再打开目标抽屉；
 * 各模块的 open/close 收敛为「调 helper + 各自的清理与取数」。
 */
function openDrawerPanel(drawerId, overlayId) {
  if (state.selectionEdit?.active && typeof closeSelectionEdit === 'function') closeSelectionEdit();
  if (typeof closeConfirmModal === 'function') closeConfirmModal();
  for (const name of [
    'closeKeySettingsDrawer',
    'closeMemoryDrawer',
    'closeProjectSummaryDrawer',
    'closeDesignTaskDrawer',
  ]) {
    const fn = window[name];
    if (typeof fn === 'function') fn();
  }
  const drawer = $(drawerId);
  const overlay = $(overlayId);
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.classList.add('open');
}

function closeDrawerPanel(drawerId, overlayId) {
  const drawer = $(drawerId);
  const overlay = $(overlayId);
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('open');
}
