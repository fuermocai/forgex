import { Fragment } from 'react';
import type { FileChangePreview } from '../../shared/desktop-api.js';
import { Icon } from './Icon.js';

/** Renders code as literal text, separate from the assistant's Markdown. */
export function FileChanges({ changes }: { changes: FileChangePreview[] }) {
  return <section className="file-changes" aria-label="文件改动">
    {changes.map((change, index) => (
      <details className="file-change" key={`${index}:${change.path}`} open>
        <summary>
          <Icon name="chevron" />
          <span className="file-change-path" title={change.path}>{change.path}</span>
          <span className="file-change-added">+{change.added}</span>
          <span className="file-change-removed">-{change.removed}</span>
        </summary>
        <div className="file-change-body" tabIndex={0} role="region" aria-label={`${change.path} 修改前后对比`}>
          <table>
            <tbody>
              {change.lines.map((line, row) => <Fragment key={row}>
                {line.gapBefore && <tr className="file-change-gap"><td colSpan={4}>⋯</td></tr>}
                <tr className={`file-change-${line.kind}`}>
                  <td className="file-change-number">{line.oldLine}</td>
                  <td className="file-change-number">{line.newLine}</td>
                  <td className="file-change-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</td>
                  <td className="file-change-code">{line.text}</td>
                </tr>
              </Fragment>)}
            </tbody>
          </table>
        </div>
        {change.truncated && <div className="file-change-note">仅显示部分改动</div>}
      </details>
    ))}
  </section>;
}
