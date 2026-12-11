export type WindowsSandboxBackend = 'srt' | 'wsl-bubblewrap';

export function isWindowsSrtBackend(platform: NodeJS.Platform, backend: WindowsSandboxBackend): boolean {
  return platform === 'win32' && backend === 'srt';
}
