import React from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import type { SessionRecord } from '@forgex/core';
import type { ApprovalRequest } from '@forgex/shared';
import { PERMISSION_MODES, PERMISSION_MODE_LABELS } from '../config/permission-mode.js';
import { MODEL_PRESETS, PROVIDERS, PROVIDERS_KEYS } from '../runtime/connect-core.js';
import type { paginateApprovalPreview } from './approval-preview.js';
import { THEME } from './theme.js';
import type { WizardStep } from './view-types.js';
import { renderInput } from './composer-view.js';

export function CommandPalette({
  commands,
  selected,
  offset,
  total,
  nameWidth,
  width,
}: {
  commands: Array<{ name: string; desc: string }>;
  selected: { name: string; desc: string } | undefined;
  offset: number;
  total: number;
  nameWidth: number;
  width: number;
}): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1} width={Math.max(1, width)} borderStyle="round" borderColor={THEME.muted} paddingX={1}>
      {commands.map((command) => {
        const active = command.name === selected?.name;
        return (
          <Box key={command.name}>
            <Text color={active ? THEME.accent : THEME.muted}>{active ? '❯ ' : '  '}</Text>
            <Text color={active ? THEME.accent : undefined} bold={active}>
              {command.name}{' '.repeat(Math.max(0, nameWidth - stringWidth(command.name)))}{'  '}
            </Text>
            <Text dimColor wrap="truncate-end">{command.desc}</Text>
          </Box>
        );
      })}
      <Text dimColor>↑/↓ 选择 · {offset + 1}-{offset + commands.length}/{total} · Tab 补全 · Enter 运行 · Esc 清空</Text>
    </Box>
  );
}

export function ApprovalPanel({
  approval,
  page,
  pageNumber,
  pageCount,
  fullyReviewed,
  selectedChoice,
  width,
}: {
  approval: ApprovalRequest;
  page: ReturnType<typeof paginateApprovalPreview>[number];
  pageNumber: number;
  pageCount: number;
  fullyReviewed: boolean;
  selectedChoice: number;
  width: number;
}): React.ReactElement {
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.warning} paddingX={1}>
      <Box>
        <Text color={THEME.warning} bold>
          ⚠ 需要审批
        </Text>
        <Text dimColor>  {approval.tool}</Text>
        <Text color={riskColor(approval.riskLevel)}>  {approval.riskLevel}</Text>
      </Box>
      <Text>{approval.reason}</Text>
      {approval.isolationNote ? <Text dimColor>{approval.isolationNote}</Text> : null}
      {approval.preview ? (
        <Box flexDirection="column">
          {approval.previewMustBeReviewed ? <Text color={THEME.warning}>完整预览 {pageNumber}/{pageCount} · {fullyReviewed ? '已逐页查看' : '使用 ↓ 继续、↑ 返回；看完后才可批准'}</Text> : null}
          {page.map((line, index) => (
            <Text key={`${pageNumber}-${index}`} dimColor={!line.continuesPrevious} wrap="wrap">
              {line.continuesPrevious ? '↪ ' : ''}{line.text || ' '}
            </Text>
          ))}
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={selectedChoice === 0 ? THEME.success : THEME.muted} inverse={selectedChoice === 0}> 批准 </Text>
        <Text>  </Text>
        <Text color={selectedChoice === 1 ? THEME.error : THEME.muted} inverse={selectedChoice === 1}> 拒绝 </Text>
        <Text dimColor>  ←/→ 选择 · Enter 确认当前选项 · Esc 拒绝</Text>
      </Box>
    </Box>
  );
}

export function WizardPanel({
  wizard,
  input,
  cursor,
  modelName,
  selectedIndex,
  width,
}: {
  wizard: WizardStep;
  input: string;
  cursor: number;
  modelName: string;
  selectedIndex: number;
  width: number;
}): React.ReactElement {
  const showList = wizard.step === 'pickModel' || wizard.step === 'provider';
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Box>
        <Text color={THEME.accent} bold>
          {wizardTitle(wizard)}
        </Text>
        <Text dimColor>  Esc 取消</Text>
      </Box>

      {wizard.step === 'pickModel' ? <ModelPicker current={modelName} selectedIndex={selectedIndex} /> : null}
      {wizard.step === 'provider' ? <ProviderPicker selectedIndex={selectedIndex} /> : null}

      {!showList ? (
        <Box marginTop={0} flexDirection="column">
          <Text color={THEME.accent}>{wizardPrompt(wizard)}</Text>
          <Box>
            <Text color={THEME.accent} bold>❯{' '}</Text>
            {input.length === 0 ? (
              <><Text inverse> </Text><Text dimColor>{wizardPlaceholder(wizard)}</Text></>
            ) : renderInput(input, cursor, wizard.step === 'apiKey', Math.max(1, width - 16))}
          </Box>
        </Box>
      ) : null}
      <Text dimColor>{wizardHint(wizard)}</Text>
    </Box>
  );
}

function ModelPicker({ current, selectedIndex }: { current: string; selectedIndex: number }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      {MODEL_PRESETS.map((preset, index) => {
        const active = index === selectedIndex;
        const isCurrent = preset.model === current;
        return (
          <Box key={preset.model}>
            <Text color={active ? THEME.accent : THEME.muted}>{active ? '❯ ' : '  '}</Text>
            <Text bold={active} inverse={active}>
              {preset.model}
            </Text>
            <Text dimColor>  {preset.label}{isCurrent ? ' · 当前' : ''}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

function ProviderPicker({ selectedIndex }: { selectedIndex: number }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      {PROVIDERS_KEYS.map((key, index) => {
        const preset = PROVIDERS[key]!;
        return (
          <Box key={key}>
            <Text color={index === selectedIndex ? THEME.accent : THEME.muted}>{index === selectedIndex ? '❯ ' : '  '}</Text>
            <Text bold={index === selectedIndex} inverse={index === selectedIndex}>
              {preset.name}
            </Text>
            <Text dimColor>  {preset.defaultBaseUrl}</Text>
          </Box>
        );
      })}
    </Box>
  );
}

export function SessionPickerPanel({
  sessions,
  selectedIndex,
  currentSessionId,
  width,
  height,
}: {
  sessions: ReadonlyArray<SessionRecord>;
  selectedIndex: number;
  currentSessionId: string;
  width: number;
  height: number;
}): React.ReactElement {
  const maxItems = Math.max(1, Math.min(7, height - 14));
  const start = Math.min(Math.max(0, selectedIndex - maxItems + 1), Math.max(0, sessions.length - maxItems));
  const visible = sessions.slice(start, start + maxItems);
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text color={THEME.accent} bold>切换会话 · ↑/↓ 选择 · Enter 打开 · Esc 返回</Text>
      {visible.map((session, offset) => {
        const index = start + offset;
        const current = session.id === currentSessionId;
        const selected = index === selectedIndex;
        const updatedAt = new Date(session.updatedAt);
        const dateLabel = Number.isNaN(updatedAt.getTime())
          ? session.updatedAt
          : updatedAt.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        const title = session.title?.trim() || '新会话';
        return (
          <Text key={session.id} color={selected ? THEME.accent : THEME.muted} inverse={selected} wrap="truncate-end">
            {selected ? ' ❯ ' : '   '}{index + 1}. {current ? '当前 · ' : ''}{title}  ·  {dateLabel}  ·  {session.model}
          </Text>
        );
      })}
      <Text dimColor>显示 {start + 1}-{Math.min(start + visible.length, sessions.length)} / {sessions.length} · 也可输入 /session 序号</Text>
    </Box>
  );
}

export function ModePicker({ selectedIndex, current, width }: { selectedIndex: number; current: string; width: number }): React.ReactElement {
  return (
    <Box marginTop={1} width={Math.max(1, width)} flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text color={THEME.accent} bold>权限模式 · ↑/↓ 选择 · Enter 应用 · Esc 关闭</Text>
      {PERMISSION_MODES.map((permissionMode, index) => (
        <Text key={permissionMode} color={index === selectedIndex ? THEME.accent : THEME.muted} inverse={index === selectedIndex}>
          {index === selectedIndex ? ' ❯ ' : '   '}{permissionMode.padEnd(9)} {PERMISSION_MODE_LABELS[permissionMode]}{permissionMode === current ? ' · 当前' : ''}
        </Text>
      ))}
      <Text dimColor>计划模式仍可用 /plan 切换</Text>
    </Box>
  );
}

function wizardTitle(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '连接模型 · 1/4 选择提供方';
    case 'baseUrl':
      return '连接模型 · 2/4 确认 baseUrl';
    case 'apiKey':
      return '连接模型 · 3/4 输入 API Key';
    case 'model':
      return '连接模型 · 4/4 确认模型名';
    case 'pickModel':
      return '切换模型';
    default:
      return '设置';
  }
}

function wizardPrompt(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '选择提供方';
    case 'baseUrl':
      return `baseUrl [${PROVIDERS[wizard.provider]?.defaultBaseUrl ?? ''}]`;
    case 'apiKey':
      return 'API Key';
    case 'model':
      return `模型名 [${PROVIDERS[wizard.provider]?.defaultModel ?? ''}]`;
    case 'pickModel':
      return '选择模型';
    default:
      return '输入';
  }
}

function wizardHint(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '↑/↓ 移动 · Enter 确认 · Esc 取消';
    case 'baseUrl':
      return '直接回车使用默认地址';
    case 'apiKey':
      return '输入不会回显，也不会明文写入配置文件';
    case 'model':
      return '直接回车使用默认模型';
    case 'pickModel':
      return '↑/↓ 移动 · Enter 切换 · Esc 取消';
    default:
      return '';
  }
}

function wizardPlaceholder(wizard: WizardStep): string {
  switch (wizard.step) {
    case 'provider':
      return '选择上方提供方';
    case 'baseUrl':
      return '输入 baseUrl';
    case 'apiKey':
      return '输入 API Key';
    case 'model':
      return '输入模型名';
    case 'pickModel':
      return '选择上方模型';
    default:
      return '输入';
  }
}

function riskColor(risk: string): string {
  if (risk === 'privileged') return THEME.error;
  if (risk === 'execute' || risk === 'write') return THEME.warning;
  return THEME.muted;
}
