/* ==========================================================================
 * chat-images.js — 输入区图片附件（本条消息级）
 *
 * 能力：
 *  - 点击图片按钮选择本地图片 / 在输入框直接粘贴剪贴板图片
 *  - 从项目 assets/ 图片库浮层选择已有图片
 *  - 发送前可移除的缩略图 chip；单条消息最多 4 张，单张 ≤ 10 MiB，仅 PNG/JPEG/WebP
 *  - 图片复制到项目 assets/ 并与消息关联；发送成功清空，校验失败/发送失败保留草稿
 *
 * 图片是"本条消息附件"，不像文档那样长期挂接上下文。
 * 本模块只管理 state.pendingImages；实际发送与历史渲染由 chat.js / ui.js 负责。
 * ========================================================================== */

const MAX_PENDING_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const readFileAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

/** 启用/禁用图片按钮（由 ui.js syncContextControls 统一调用） */
function syncChatImageControls() {
  const uploadBtn = $('imageUploadBtn');
  const libraryBtn = $('imageLibraryBtn');
  const enabled =
    !!state.currentProjectId &&
    !state.isLoading &&
    !state.projectSelectionPending &&
    !state.conversationSelectionPending;
  if (uploadBtn) uploadBtn.disabled = !enabled;
  if (libraryBtn) libraryBtn.disabled = !enabled;
}

function renderPendingImages() {
  const bar = $('pendingImagesBar');
  if (!bar) return;
  const images = state.pendingImages || [];
  if (images.length === 0) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  bar.style.display = 'flex';
  bar.innerHTML = images
    .map((img, i) => {
      const src = img.dataUrl || resolveAssetSrc(img.path);
      const name = img.name || (img.path || '').split('/').pop() || `图片 ${i + 1}`;
      return `
      <div class="pending-image-chip" data-index="${i}">
        <img class="pending-image-thumb" src="${escapeHtmlAttr(src)}" alt="${escapeHtmlAttr(name)}" />
        <button type="button" class="pending-image-remove" data-remove-index="${i}" title="移除图片" aria-label="移除图片">
          <i aria-hidden="true" data-lucide="x" class="icon-10"></i>
        </button>
      </div>`;
    })
    .join('');
  bar.querySelectorAll('[data-remove-index]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.getAttribute('data-remove-index'));
      removePendingImage(idx);
    });
  });
  if (window.lucide) lucide.createIcons({ root: bar });
}

function removePendingImage(index) {
  if (index < 0 || index >= state.pendingImages.length) return;
  state.pendingImages.splice(index, 1);
  renderPendingImages();
  syncChatImageControls();
}

function clearPendingImages() {
  state.pendingImages = [];
  renderPendingImages();
}

/** 发送成功后按路径移除已落库的图片；失败/取消时未发送的图片继续保留为草稿。 */
function removePendingImagesByPaths(paths) {
  const sent = new Set((paths || []).filter(Boolean));
  if (sent.size === 0) return;
  state.pendingImages = (state.pendingImages || []).filter((img) => !sent.has(img.path));
  renderPendingImages();
  syncChatImageControls();
}

function getPendingImagePaths() {
  return (state.pendingImages || []).map((img) => img.path).filter(Boolean);
}

const hasPendingImage = (path) =>
  (state.pendingImages || []).some((img) => img.path === path);

async function addImageFile(file) {
  if (!file) return false;
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
    toast('仅支持 PNG、JPEG 或 WebP 图片', 'error');
    return false;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    toast('单张图片不能超过 10 MiB', 'error');
    return false;
  }
  if (state.pendingImages.length >= MAX_PENDING_IMAGES) {
    toast(`单条消息最多添加 ${MAX_PENDING_IMAGES} 张图片`, 'info');
    return false;
  }
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return false;
  }
  try {
    const dataUrl = await readFileAsDataUrl(file);
    const result = await window.api.chat.uploadImage(state.currentProjectId, dataUrl);
    if (!result?.success || !result.data?.path) {
      toast(result?.error || '图片上传失败', 'error');
      return false;
    }
    state.pendingImages.push({
      path: result.data.path,
      mediaType: result.data.mediaType || file.type,
      sizeBytes: result.data.sizeBytes || file.size,
      dataUrl,
      name: file.name || result.data.path.split('/').pop(),
    });
    renderPendingImages();
    syncChatImageControls();
    return true;
  } catch (e) {
    toast('图片上传失败：' + (e?.message || '请重试'), 'error');
    return false;
  }
}

async function handleImageFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.type.startsWith('image/'));
  if (files.length === 0) return;
  let added = 0;
  for (const file of files) {
    if (state.pendingImages.length >= MAX_PENDING_IMAGES) {
      toast(`单条消息最多添加 ${MAX_PENDING_IMAGES} 张图片`, 'info');
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const ok = await addImageFile(file);
    if (ok) added += 1;
  }
  if (added > 0) {
    const input = $('chatInput');
    if (input) input.focus();
  }
}

function triggerChatImagePicker() {
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  const fileInput = $('chatImageFileInput');
  if (!fileInput) return;
  fileInput.value = '';
  fileInput.click();
}

async function addImageFromLibrary(image) {
  if (!image?.path) return;
  if (hasPendingImage(image.path)) {
    toast('该图片已在本条消息中', 'info');
    return;
  }
  if (state.pendingImages.length >= MAX_PENDING_IMAGES) {
    toast(`单条消息最多添加 ${MAX_PENDING_IMAGES} 张图片`, 'info');
    return;
  }
  state.pendingImages.push({
    path: image.path,
    mediaType: image.mediaType,
    sizeBytes: image.sizeBytes,
    name: image.name,
  });
  renderPendingImages();
  syncChatImageControls();
}

async function openProjectImagePicker() {
  if (!state.currentProjectId) {
    toast('请先选择一个项目', 'error');
    return;
  }
  let images = [];
  try {
    const result = await window.api.project.listImages(state.currentProjectId);
    if (!result?.success) {
      toast(result?.error || '读取项目图片失败', 'error');
      return;
    }
    images = result.data?.images || [];
  } catch (e) {
    toast('读取项目图片失败：' + (e?.message || '请重试'), 'error');
    return;
  }

  const existing = document.getElementById('projectImagePickerOverlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay project-image-picker-overlay';
  overlay.id = 'projectImagePickerOverlay';
  const body = images.length
    ? `
      <div class="project-image-grid">
        ${images
          .map((img) => {
            const src = resolveAssetSrc(img.path);
            const selected = hasPendingImage(img.path);
            const kb = (img.sizeBytes / 1024).toFixed(0);
            return `
            <button type="button" class="project-image-item ${selected ? 'is-selected' : ''}" data-path="${escapeHtmlAttr(img.path)}" ${selected ? 'disabled' : ''} title="${escapeHtmlAttr(img.name)}（${kb} KB）">
              <img src="${escapeHtmlAttr(src)}" alt="${escapeHtmlAttr(img.name)}" loading="lazy" />
              <span class="project-image-name">${escapeHtml(img.name)}</span>
              ${selected ? '<span class="project-image-added">已添加</span>' : ''}
            </button>`;
          })
          .join('')}
      </div>`
    : `<div class="project-image-empty">项目 assets/ 中还没有图片。可先点击输入栏的图片按钮上传。</div>`;

  overlay.innerHTML = `
    <div class="modal project-image-picker" role="dialog" aria-modal="true" aria-label="选择项目图片">
      <button class="modal-close" type="button" aria-label="关闭"><i data-lucide="x" class="icon-16" aria-hidden="true"></i></button>
      <h3 class="modal-title">选择项目图片</h3>
      <div class="project-image-body">${body}</div>
    </div>`;
  document.body.appendChild(overlay);
  // 动态创建的浮层需要补 .show class 才能从透明过渡到可见（与静态浮层一致）
  requestAnimationFrame(() => overlay.classList.add('show'));
  if (window.lucide) lucide.createIcons({ root: overlay });

  const close = () => {
    document.removeEventListener('keydown', onEsc, true);
    overlay.classList.remove('show');
    setTimeout(() => overlay.remove(), 200); // 等待淡出过渡后再移除 DOM
  };
  // 动态浮层不在 closeTopModal 的静态模态清单里，Esc 需自行接管（模态双通道规范）
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onEsc, true);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  overlay.querySelector('.modal-close')?.addEventListener('click', close);
  overlay.querySelectorAll('.project-image-item').forEach((item) => {
    item.addEventListener('click', async () => {
      const path = item.getAttribute('data-path');
      const image = images.find((x) => x.path === path);
      await addImageFromLibrary(image);
      item.classList.add('is-selected');
      item.disabled = true;
      item.querySelector('.project-image-added')?.remove();
      const tag = document.createElement('span');
      tag.className = 'project-image-added';
      tag.textContent = '已添加';
      item.appendChild(tag);
    });
  });
}

function setupChatImages() {
  const fileInput = $('chatImageFileInput');
  if (fileInput && !fileInput.dataset.bound) {
    fileInput.dataset.bound = '1';
    fileInput.addEventListener('change', () => {
      void handleImageFiles(fileInput.files);
    });
  }
  const chatInput = $('chatInput');
  if (chatInput && !chatInput.dataset.imagePasteBound) {
    chatInput.dataset.imagePasteBound = '1';
    chatInput.addEventListener('paste', (e) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (files.some((f) => f.type.startsWith('image/'))) {
        e.preventDefault();
        void handleImageFiles(files);
      }
    });
  }
  renderPendingImages();
  syncChatImageControls();
}

// 脚本位于 body 末尾，DOM 已就绪，直接初始化。
setupChatImages();
