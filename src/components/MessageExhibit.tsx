import { SiteHeader } from './SiteHeader';

export interface MessageContent {
  note: string;
  heading: string;
  lines: string[];
  hint?: string;
  docTitle: string;
}

export const MESSAGES = {
  expired: {
    note: '链接已过期',
    heading: '这一帧已经收起。',
    lines: ['分享已经到期。', '链接到期后，内容不再可访问。'],
    hint: '如果还需要它，请让分享者重新上传。',
    docTitle: '链接已过期 · 显影',
  },
  notfound: {
    note: '链接不存在',
    heading: '没有找到这一帧。',
    lines: ['链接可能不完整，', '或者这一帧还没有完成上传。'],
    hint: '请让分享者把完整链接再发一次。',
    docTitle: '没有找到这一帧 · 显影',
  },
  badkey: {
    note: '无法解密',
    heading: '无法解开这一帧。',
    lines: ['链接里的密钥缺失，或者与内容不匹配。', '缺少密钥时，任何人都帮不上忙。'],
    hint: '请确认复制了完整链接，# 后面的部分不能少。',
    docTitle: '无法解开这一帧 · 显影',
  },
} satisfies Record<string, MessageContent>;

/** 浅色展厅里的提示页：空画框 + 一行宋体标题 + 解释。用于过期、链接不存在、密钥不对等。 */
export function MessageExhibit({ message }: { message: MessageContent }) {
  return (
    <>
      <a className="skip-link" href="#main">跳到主要内容</a>
      <SiteHeader note={message.note} />
      <main id="main" className="view-expired">
        <div className="empty-exhibit">
          <div className="empty-frame" aria-hidden="true">
            <div className="empty-mat"><span className="seal seal-ghost">显</span></div>
          </div>
          <div className="empty-copy">
            <h1>{message.heading}</h1>
            <p>
              {message.lines.map((line, index) => (
                <span key={line}>{index > 0 ? <br /> : null}{line}</span>
              ))}
            </p>
            {message.hint ? <p className="empty-sub">{message.hint}</p> : null}
          </div>
        </div>
      </main>
    </>
  );
}
