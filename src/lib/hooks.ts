import { useEffect } from 'react';

export type Tone = 'light' | 'dark';
/**
 * 页面要求的色调：
 * - `auto`：跟随系统的浅色 / 深色偏好（展厅、提示页、加载页）
 * - `dark`：暗室；短片查看页无论系统明暗都保持暗色
 */
export type TonePreference = Tone | 'auto';

const DARK_QUERY = '(prefers-color-scheme: dark)';
const THEME_COLORS: Record<Tone, string> = { light: '#FBFBF8', dark: '#0F0F0E' };

/** 把页面偏好与系统偏好合成实际显示的色调。 */
export function resolveTone(preference: TonePreference, systemDark: boolean): Tone {
  if (preference === 'dark') return 'dark';
  if (preference === 'auto' && systemDark) return 'dark';
  return 'light';
}

function systemPrefersDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches;
}

/** 同步 html / body 的 data-tone（CSS 令牌挂在 html 上，首帧前由 index.html 内联脚本先定一次）与地址栏主题色。 */
function applyTone(tone: Tone): void {
  document.documentElement.dataset.tone = tone;
  document.body.dataset.tone = tone;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[tone]);
}

/** 切换整页的底色与浏览器地址栏主题色；`auto` 会监听系统明暗变化并实时跟随。 */
export function useTone(preference: TonePreference = 'auto'): void {
  useEffect(() => {
    const apply = () => applyTone(resolveTone(preference, systemPrefersDark()));
    apply();
    if (preference !== 'auto' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(DARK_QUERY);
    const onChange = () => apply();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [preference]);
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}
