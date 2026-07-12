import { describe, it, expect } from 'vitest';
import { toErrorMessage } from '../src/utils/error.js';

describe('toErrorMessage', () => {
  it('应提取Error实例的message', () => {
    expect(toErrorMessage(new Error('测试错误'))).toBe('测试错误');
  });

  it('应处理字符串错误', () => {
    expect(toErrorMessage('字符串错误')).toBe('字符串错误');
  });

  it('应处理null返回未知错误', () => {
    expect(toErrorMessage(null)).toBe('未知错误');
  });

  it('应处理undefined返回未知错误', () => {
    expect(toErrorMessage(undefined)).toBe('未知错误');
  });

  it('应将对象转为字符串', () => {
    expect(toErrorMessage({ code: 500 })).toBe('[object Object]');
  });

  it('应将数字转为字符串', () => {
    expect(toErrorMessage(42)).toBe('42');
  });
});
