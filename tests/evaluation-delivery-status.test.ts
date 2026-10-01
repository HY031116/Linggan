import { describe, expect, it } from 'vitest';
import { classifyDeliveryStatus } from '../scripts/evaluation/delivery-status.js';

describe('classifyDeliveryStatus', () => {
  it('marks stopped, non-empty answers complete', () => {
    expect(classifyDeliveryStatus('answer', 'stop')).toBe('complete');
  });

  it('keeps truncation visible even when the answer includes a warning', () => {
    expect(classifyDeliveryStatus('partial answer\n\nIncomplete', 'length')).toBe('truncated');
  });

  it('classifies whitespace and missing text as empty', () => {
    expect(classifyDeliveryStatus(' \n ', 'stop')).toBe('empty');
    expect(classifyDeliveryStatus(undefined, undefined)).toBe('empty');
  });

  it('does not treat a tool-call finish as a delivered answer', () => {
    expect(classifyDeliveryStatus('tool call payload', 'tool_calls')).toBe('error');
  });
});
