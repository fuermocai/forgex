import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { THEME } from './theme.js';
import type { Line } from './view-types.js';
import { fileChangeRows } from './file-changes.js';
import { RichText } from './rich-text.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** 动画状态限制在 spinner 子组件内，避免每帧都重绘整个 TUI。 */
export function AnimatedSpinner(): React.ReactElement {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrame((current) => (current + 1) % SPINNER.length);
    }, 120);
    return () => clearInterval(timer);
  }, []);

  return <Text color={THEME.accent}>{SPINNER[frame]} </Text>;
}

export function LineView({ line }: { line: Line }): React.ReactElement {
  switch (line.kind) {
    case 'banner':
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Text>
            <Text color={THEME.brand} bold>
              ◆ ForgeX
            </Text>
            <Text dimColor>  {line.text}</Text>
          </Text>
          <Text dimColor>会话式 Coding Agent</Text>
        </Box>
      );
    case 'user':
      return (
        <Box marginTop={1}>
          <Text color={THEME.accent} bold>
            ❯{' '}
          </Text>
          <Box flexDirection="column" flexGrow={1}>
            <Text bold>{line.text}</Text>
          </Box>
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1}>
          <Text color={THEME.brand}>◆ </Text>
          <Box flexDirection="column" flexGrow={1}>
            <RichText text={line.text} />
          </Box>
        </Box>
      );
    case 'tool':
      return (
        <Box paddingLeft={2} flexDirection="column">
          <Text>
            <Text color={line.status === 'fail' ? THEME.error : THEME.success}>
              {line.status === 'fail' ? '✗ ' : '⏺ '}
            </Text>
            <Text bold>{line.text}</Text>
            {line.detail ? (
              <Text color={line.status === 'fail' ? THEME.error : undefined} dimColor={line.status !== 'fail'}>
                {'  '}{line.detail}
              </Text>
            ) : null}
          </Text>
          {line.fileChanges && fileChangeRows(line.fileChanges, line.text === 'apply_workspace_edit').map((row, index) => (
            <Text key={index} wrap="truncate-end" dimColor={row.tone === 'equal'} bold={row.tone === 'header'}
              color={row.tone === 'add' ? THEME.success : row.tone === 'del' ? THEME.error : undefined}>
              {'  '}{row.text}
            </Text>
          ))}
        </Box>
      );
    case 'error':
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {line.text.split('\n').map((part, index) => (
            <Text key={index} color={THEME.error}>
              {index === 0 ? '✗ ' : '  '}
              {part}
            </Text>
          ))}
        </Box>
      );
    case 'notice':
    default:
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {line.text.split('\n').map((part, index) => (
            <Text key={index} dimColor>
              {index === 0 ? 'ℹ ' : '  '}
              {part}
            </Text>
          ))}
        </Box>
      );
  }
}
