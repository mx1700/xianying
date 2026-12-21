import { useEffect } from 'react';

export type Tone = 'light' | 'dark';

/** 切换整页的底色与浏览器地址栏主题色。 */
export function useTone(tone: Tone): void {
  useEffect(() => {
    document.body.dataset.tone = tone;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', tone === 'dark' ? '#0F0F0E' : '#FBFBF8');
    return () => {
      document.body.dataset.tone = 'light';
      if (meta) meta.setAttribute('content', '#FBFBF8');
    };
  }, [tone]);
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}
