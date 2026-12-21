import { Lock } from 'lucide-react';

export function SiteHeader({ note }: { note: string }) {
  return (
    <header className="site-head">
      <div className="brand" aria-label="显影">
        <span className="seal" aria-hidden="true">显</span>
        <span className="brand-name">显影</span>
      </div>
      <p className="head-note">
        <Lock size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>{note}</span>
      </p>
    </header>
  );
}
