import { useEffect, useState } from 'react';
import { OwnerPage } from './components/OwnerPage';
import { ViewerPage } from './components/ViewerPage';
import { MessageExhibit } from './components/MessageExhibit';
import { useDocumentTitle, useTone } from './lib/hooks';

function NotFoundPage() {
  useTone('light');
  useDocumentTitle('页面不存在 · 显影');
  return (
    <MessageExhibit
      message={{
        note: '页面不存在',
        heading: '这里没有挂画。',
        lines: ['地址可能写错了。', '分享链接应该长这样：/s/…'],
        hint: '回到分享者给你的链接再试一次。',
        docTitle: '页面不存在 · 显影',
      }}
    />
  );
}

export default function App() {
  const [pathname, setPathname] = useState(() => location.pathname);

  useEffect(() => {
    const onPop = () => setPathname(location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const share = /^\/s\/([A-Za-z0-9_-]{16,64})\/?$/.exec(pathname);
  if (share) return <ViewerPage id={share[1]!} />;
  if (pathname === '/' || pathname === '/index.html') return <OwnerPage />;
  return <NotFoundPage />;
}
