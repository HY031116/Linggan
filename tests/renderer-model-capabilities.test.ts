import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type Capabilities = Record<string, { supports_images: boolean }>;
interface Field {
  value: string;
  checked: boolean;
  disabled: boolean;
  title: string;
  textContent: string;
}

function extractFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'));
  if (!match) throw new Error(`Renderer function missing: ${name}`);
  return match[0];
}

function createHarness(capabilities: Capabilities = {}) {
  const fields: Record<string, Field> = {};
  const field = (id: string): Field =>
    (fields[id] ??= { value: '', checked: false, disabled: false, title: '', textContent: '' });
  field('cfgProvider').value = 'openai';
  field('cfgModel').value = 'shared-model';
  field('cfgMaxTokens').value = '32000';
  field('cfgContextWindow').value = '256000';
  field('cfgTemperature').value = '0.7';
  const update = vi.fn(async (_updates: unknown) => ({ success: true }));
  const sandbox = {
    $: field,
    structuredClone,
    window: { api: { config: { update } } },
    state: { hasLLMConfig: false },
    PROVIDER_PRESETS: { openai: { requiresAuth: true }, custom: { requiresAuth: true } },
    updateConfigWarning: vi.fn(),
    updateEmptyState: vi.fn(),
    closeSettingsModal: vi.fn(),
    toast: vi.fn(),
    escapeHtml: (value: string) => value,
    escapeHtmlAttr: (value: string) => value,
    initialCapabilities: capabilities,
  };
  const ui = readFileSync('src/renderer/ui.js', 'utf8');
  const switcher = readFileSync('src/renderer/model-switcher.js', 'utf8');
  const functions = [
    'readModelCapabilityDrafts',
    'syncModelCapabilityFields',
    'imageCapabilityKeys',
    'readProviderFields',
    'captureFixedBaseline',
    'fullSettingsState',
    'cleanSettingsState',
    'isSettingsDirty',
    'updateSettingsDirtyState',
    'saveSettings',
  ].map((name) => extractFunction(ui, name));
  return {
    field,
    update,
    api: runInNewContext(
      `let providerVault = { openai: { api_key: '', base_url: '', model: 'shared-model' } };
       let providerDrafts = {}, fixedBaseline = null, viewedCapabilityKey = '';
       let modelCapabilities = structuredClone(initialCapabilities);
       let modelCapabilitiesBaseline = structuredClone(initialCapabilities);
       const modelSwitcherState = { switchable: { modelCapabilities: initialCapabilities,
         current: { provider: 'openai', model: 'shared-model' } } };
       ${functions.join('\n')}
       ${extractFunction(switcher, 'modelSupportsImages')}
       ${extractFunction(switcher, 'renderModelOption')}
       captureFixedBaseline(); syncModelCapabilityFields();
       ({ syncModelCapabilityFields, readModelCapabilityDrafts, isSettingsDirty,
          saveSettings, renderModelOption })`,
      sandbox,
    ) as {
      syncModelCapabilityFields: () => void;
      readModelCapabilityDrafts: () => Capabilities;
      isSettingsDirty: () => boolean;
      saveSettings: () => Promise<void>;
      renderModelOption: (provider: string, model: string, active: boolean) => string;
    },
  };
}

describe('模型识图能力设置', () => {
  it('未配置能力默认关闭，缺失与显式 false 不会产生未保存修改', () => {
    const { field, api } = createHarness();
    expect(field('cfgSupportsImages').checked).toBe(false);
    expect(api.isSettingsDirty()).toBe(false);
    api.syncModelCapabilityFields();
    expect(api.readModelCapabilityDrafts()['openai:shared-model']).toBeUndefined();
    expect(api.isSettingsDirty()).toBe(false);
    const explicitFalse = createHarness({ 'openai:shared-model': { supports_images: false } });
    expect(explicitFalse.api.isSettingsDirty()).toBe(false);
  });

  it('切换模型和供应商时分别保留未保存的能力草稿', () => {
    const { field, api } = createHarness();
    field('cfgSupportsImages').checked = true;
    field('cfgModel').value = 'other-model';
    api.syncModelCapabilityFields();
    expect(field('cfgSupportsImages').checked).toBe(false);
    field('cfgModel').value = 'shared-model';
    field('cfgProvider').value = 'custom';
    api.syncModelCapabilityFields();
    expect(field('cfgSupportsImages').checked).toBe(false);
    field('cfgProvider').value = 'openai';
    api.syncModelCapabilityFields();
    expect(field('cfgSupportsImages').checked).toBe(true);
    expect(api.readModelCapabilityDrafts()['custom:shared-model']).toBeUndefined();
  });

  it('保存上传能力草稿并重建干净基准，取消勾选仍视为修改', async () => {
    const { field, api, update } = createHarness();
    field('cfgSupportsImages').checked = true;
    expect(api.isSettingsDirty()).toBe(true);
    await api.saveSettings();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        llm: expect.objectContaining({
          model_capabilities: { 'openai:shared-model': { supports_images: true } },
        }),
      }),
    );
    expect(api.isSettingsDirty()).toBe(false);
    field('cfgSupportsImages').checked = false;
    expect(api.isSettingsDirty()).toBe(true);
    await api.saveSettings();
    expect(api.isSettingsDirty()).toBe(false);
  });

  it('模型列表按供应商与模型显示识图标识', () => {
    const { api } = createHarness({ 'openai:shared-model': { supports_images: true } });
    expect(api.renderModelOption('openai', 'shared-model', true)).toContain('>识图</span>');
    expect(api.renderModelOption('custom', 'shared-model', false)).not.toContain('>识图</span>');
    expect(api.renderModelOption('openai', 'unknown', false)).not.toContain('>识图</span>');
  });

  it('保存失败保留能力草稿及未保存状态', async () => {
    const { field, api, update } = createHarness();
    update.mockResolvedValueOnce({ success: false });
    field('cfgSupportsImages').checked = true;
    await api.saveSettings();
    expect(api.isSettingsDirty()).toBe(true);
    expect(api.readModelCapabilityDrafts()['openai:shared-model']).toEqual({
      supports_images: true,
    });
  });
});
