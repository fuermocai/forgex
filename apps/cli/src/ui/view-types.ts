import type { FileChangePreview } from '@forgex/shared';

export type LineKind = 'banner' | 'user' | 'assistant' | 'tool' | 'notice' | 'error';
export type ToolStatus = 'ok' | 'fail';

export interface Line {
  id: number;
  kind: LineKind;
  text: string;
  detail?: string;
  status?: ToolStatus;
  fileChanges?: FileChangePreview[];
}

/** `/connect` 向导状态机 */
export type WizardStep =
  | { step: 'provider' }
  | { step: 'baseUrl'; provider: string }
  | { step: 'apiKey'; provider: string; baseUrl: string }
  | { step: 'model'; provider: string; baseUrl: string; apiKey: string }
  | { step: 'pickModel' };
