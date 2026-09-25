export type KeySettingValueType = 'number' | 'formula' | 'enum' | 'string';

export interface KeySettingCandidate {
  key: string;
  concept: string;
  value: string;
  value_type: KeySettingValueType;
  unit: string;
  source_section: string;
  source_quote: string;
}
