import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (char) => {
    const escaped: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return escaped[char];
  });

const readFunction = (relativePath: string, name: string, nextFunction: string): string => {
  const source = fs.readFileSync(
    new URL(`../src/renderer/${relativePath}`, import.meta.url),
    'utf8',
  );
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`function ${nextFunction}(`, start);
  if (start < 0 || end < 0) throw new Error(`无法提取 renderer 函数：${name}`);
  return source.slice(start, end);
};

describe('renderer failure feedback', () => {
  it('uses provider-neutral recovery guidance for model authentication, quota, and ID errors', () => {
    const source = readFunction('utils.js', 'humanizeError', 'truncateText');
    const context = { escapeHtml };
    vm.runInNewContext(`${source}\nglobalThis.humanizeError = humanizeError;`, context);
    const humanizeError = (context as { humanizeError: (error: string) => string }).humanizeError;

    expect(humanizeError('401 invalid api key')).toContain('当前模型服务商');
    expect(humanizeError('401 invalid api key')).not.toContain('DeepSeek');
    expect(humanizeError('402 quota exceeded')).toContain('该服务商的控制台');
    expect(humanizeError('model not found')).toContain('当前服务商');
  });

  it('explains image-route failures and confirms the draft remains available to retry', () => {
    const source = readFunction('utils.js', 'humanizeError', 'truncateText');
    const context = { escapeHtml };
    vm.runInNewContext(`${source}\nglobalThis.humanizeError = humanizeError;`, context);
    const humanizeError = (context as { humanizeError: (error: string, code: string) => string })
      .humanizeError;

    expect(humanizeError('', 'VISION_NOT_CONFIGURED')).toContain('图片仍保留在输入区');
    expect(humanizeError('unsupported <image>', 'VISION_REQUEST_FAILED')).toContain(
      'unsupported &lt;image&gt;',
    );
    expect(humanizeError('unsupported <image>', 'VISION_REQUEST_FAILED')).toContain(
      '修正后可直接重试',
    );
  });

  it('shows escaped per-tool failure details in the collapsed multi-tool summary', () => {
    const source = readFunction('ui.js', 'buildRoundToolStepsHtml', 'getToolIcon');
    const context = {
      isStreamingDone: true,
      escapeHtml,
      escapeHtmlAttr: escapeHtml,
      getToolLabel: (tool: string) => ({ label: tool }),
      renderSingleStep: () => '<div></div>',
    };
    vm.runInNewContext(`${source}\nglobalThis.renderSummary = buildRoundToolStepsHtml;`, context);
    const render = (
      context as {
        renderSummary: (
          steps: Array<Record<string, unknown>>,
          current: boolean,
          roundIndex: number,
        ) => string;
      }
    ).renderSummary;

    const summary = render(
      [
        { tool: '读取文档', args: {}, failed: true, error: '文档不可读 <path>' },
        { tool: '检索', args: {}, failed: true, error: '索引服务超时' },
        { tool: '自检', args: {}, done: true, failed: false },
      ],
      false,
      0,
    );

    expect(summary).toContain('2 个操作失败，1 个已完成');
    expect(summary).toContain('读取文档：文档不可读 &lt;path&gt;');
    expect(summary).toContain('检索：索引服务超时');
    expect(summary).toContain('tool-steps-summary-error');
  });

  it('renders model switch failures as an accessible alert with an unchanged-state hint', () => {
    const source = readFunction(
      'model-switcher.js',
      'renderModelSwitchError',
      'renderModelDropdown',
    );
    const context = {
      modelSwitcherState: { switchError: 'model <invalid>' },
      escapeHtml,
    };
    vm.runInNewContext(`${source}\nglobalThis.renderError = renderModelSwitchError;`, context);
    const render = (context as { renderError: () => string }).renderError;
    const html = render();

    expect(html).toContain('role="alert"');
    expect(html).toContain('model &lt;invalid&gt;');
    expect(html).toContain('当前模型未更改');
  });
});

