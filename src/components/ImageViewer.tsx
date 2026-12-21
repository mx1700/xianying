import { Download } from 'lucide-react';
import type { EncryptedManifest } from '../shared/format';
import { formatBytes, formatMimeLabel, stripExtension } from '../shared/format';
import { SiteHeader } from './SiteHeader';

interface Props {
  manifest: EncryptedManifest;
  blobUrl: string;
  width: number;
  height: number;
}

/** 图片查看页：白墙展厅，墙签只放作品名、规格与下载。 */
export function ImageViewer({ manifest, blobUrl, width, height }: Props) {
  const title = stripExtension(manifest.name);
  return (
    <>
      <a className="skip-link" href="#main">跳到主要内容</a>
      <SiteHeader note="端到端加密" />
      <main id="main" className="view-photo">
        <figure className="exhibit">
          <div className="print-wrap">
            <img className="print" src={blobUrl} width={width} height={height} alt={title} />
          </div>
          <figcaption className="wall-label">
            <div className="label-text">
              <h1 className="work-title">{title}</h1>
              <p className="work-meta">
                <span>{formatMimeLabel(manifest.mime)}</span>
                <span>{width} × {height}</span>
                <span>{formatBytes(manifest.size)}</span>
              </p>
            </div>
            <a className="text-action" href={blobUrl} download={manifest.name}>
              <Download size={15} strokeWidth={1.8} aria-hidden="true" />下载原图
            </a>
          </figcaption>
        </figure>
      </main>
    </>
  );
}
