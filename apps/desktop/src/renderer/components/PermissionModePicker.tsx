import { useEffect, useRef, useState } from 'react';
import type { PermissionMode } from '../../shared/desktop-api.js';
import { Icon } from './Icon.js';

const MODES: ReadonlyArray<{ id: PermissionMode; label: string; description: string; risky?: boolean }> = [
  { id: 'readonly', label: '只读', description: '拒绝写文件和执行命令。' },
  { id: 'standard', label: '标准', description: '默认自动放行常规工作区文件编辑；命令、LSP 修改和其他写入仍需审批。' },
  { id: 'trusted', label: '受信', description: '写入自动放行；命令仍按审批设置处理。' },
  { id: 'yolo', label: '放开', description: '关闭人工审批并放行工具操作；硬拒绝仍生效，风险最高。', risky: true },
];

export function PermissionModePicker(props: {
  mode: PermissionMode;
  busy: boolean;
  projectSelected: boolean;
  onSelect(mode: PermissionMode): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PermissionMode | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const currentMode = MODES.find((item) => item.id === props.mode) ?? MODES[1]!;
  const disabled = props.busy;

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      return undefined;
    }
    if (!open) return undefined;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [disabled, open]);

  const select = async (mode: PermissionMode) => {
    if (pending) return;
    if (mode === props.mode) {
      setOpen(false);
      return;
    }
    setPending(mode);
    try {
      await props.onSelect(mode);
      setOpen(false);
    } finally {
      setPending(null);
    }
  };

  const title = props.busy
    ? 'Agent 正在运行，结束或取消后可切换权限模式'
    : !props.projectSelected
      ? '选择项目后，此模式会应用于后续会话'
      : '切换当前项目的权限模式';

  return (
    <div className="permission-control" ref={rootRef}>
      <button
        type="button"
        className="permission-pill"
        data-mode={props.mode}
        title={title}
        aria-label={`权限模式：${currentMode.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled || pending !== null}
        onClick={() => setOpen((visible) => !visible)}
      >
        <span aria-hidden="true" />
        {currentMode.label}
        <Icon name="chevron" />
      </button>
      {open && <div className="permission-menu" role="menu" aria-label="选择权限模式">
        <div className="permission-menu-heading">权限模式</div>
        {MODES.map((mode) => <button
          type="button"
          role="menuitemradio"
          className={`permission-option ${mode.risky ? 'risky' : ''}`}
          aria-checked={mode.id === props.mode}
          key={mode.id}
          disabled={pending !== null}
          onClick={() => void select(mode.id)}
        >
          <span className="permission-option-copy"><strong>{mode.label}</strong><small>{mode.description}</small></span>
          {mode.id === props.mode && <span className="permission-current-mark" aria-label="当前模式">✓</span>}
        </button>)}
        <p className="permission-menu-note">仅作用于本次桌面运行，不会修改项目配置。</p>
      </div>}
    </div>
  );
}
