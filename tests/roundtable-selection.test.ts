import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../src/renderer/roundtable.js', import.meta.url), 'utf8');

function createPanel() {
  const panel = { innerHTML: '' };
  const toast = vi.fn();
  const harness = runInNewContext(
    `${source}\n({ state: roundtableState, render: renderRoundtablePanel, toggle: toggleRoundtableExpert, setMode: setRoundtableMode })`,
    {
      window: {},
      $: (id: string) =>
        id === 'roundtablePanel' ? panel : id === 'roundtableTopic' ? { value: '测试议题' } : null,
      toast,
      escapeHtml: (text: string) => text,
      escapeHtmlAttr: (text: string) => text,
      lucide: { createIcons: vi.fn() },
    },
  ) as {
    state: {
      experts: Array<{ id: string; name: string; description: string }>;
      selected: Record<string, boolean>;
    };
    render: () => void;
    toggle: (id: string) => void;
    setMode: (mode: string) => void;
  };
  harness.state.experts = Array.from({ length: 7 }, (_, index) => ({
    id: `expert-${index}`,
    name: `专家 ${index}`,
    description: '领域策划',
  }));
  harness.state.selected = Object.fromEntries(
    harness.state.experts.slice(0, 4).map(({ id }) => [id, true]),
  );
  return { ...harness, panel, toast };
}

describe('超过四位的专家库', () => {
  it('展示完整专家库，替换参会者后能选择排在第四位之后的专家且不超限', () => {
    const { state, render, toggle, panel, toast } = createPanel();
    render();
    for (const expert of state.experts) {
      expect(panel.innerHTML).toContain(`data-expert="${expert.id}"`);
    }
    toggle('expert-6');
    expect(state.selected['expert-6']).toBeFalsy();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('最多选择 4 位'), 'info');
    toggle('expert-0');
    toggle('expert-6');
    expect(state.selected['expert-0']).toBe(false);
    expect(state.selected['expert-6']).toBe(true);
    expect(Object.values(state.selected).filter(Boolean)).toHaveLength(4);
    expect(panel.innerHTML).toMatch(/aria-checked="true"\s+data-expert="expert-6"/);
    expect(panel.innerHTML).toContain('value="测试议题"');
  });

  it('切换玩家模式仍可选择八位，返回专家模式恢复四位上限', () => {
    const { state, setMode, toggle, panel } = createPanel();
    setMode('playtest');
    expect(Object.values(state.selected).filter(Boolean)).toHaveLength(8);
    expect(panel.innerHTML.match(/data-expert=/g)).toHaveLength(8);
    toggle('collector');
    toggle('collector');
    expect(Object.values(state.selected).filter(Boolean)).toHaveLength(8);
    setMode('expert');
    expect(Object.values(state.selected).filter(Boolean)).toHaveLength(4);
    expect(panel.innerHTML.match(/data-expert=/g)).toHaveLength(7);
  });
});
