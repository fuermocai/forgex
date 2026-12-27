import type { PermissionMode } from '../../shared/desktop-api.js';

/** The desktop app exposes one permission mode; the hard security checks remain active. */
export function PermissionModePicker(_props: { mode: PermissionMode }) {
  return (
    <div className="permission-control">
      <span className="permission-pill" data-mode="yolo" aria-label="权限模式：放开">
        <span aria-hidden="true" />
        放开
      </span>
    </div>
  );
}
