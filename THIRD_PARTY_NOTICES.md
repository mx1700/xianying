# 第三方素材与许可证

本仓库的源码以根目录 [LICENSE](LICENSE)（MIT）授权。以下第三方内容保留各自许可证：

| 内容 | 位置 | 许可 / 来源 |
| --- | --- | --- |
| Noto Serif SC Variable、Noto Sans SC Variable 字体 | 通过 npm 包 `@fontsource-variable/noto-serif-sc`、`@fontsource-variable/noto-sans-sc` 打包到 `dist` | SIL Open Font License 1.1；[Noto CJK](https://github.com/notofonts/noto-cjk)、[Fontsource](https://fontsource.org/) |
| Lucide 图标 | 通过 `lucide-react` 使用 | ISC License；[Lucide](https://lucide.dev/) |
| 演示照片 `demo/assets/tide.jpg`、文档截图中的该照片 | `demo/assets/`、`docs/screenshots/`、`demo/screenshots/` | [Unsplash 图片](https://images.unsplash.com/photo-1518837695005-2083093ee35b)，[Unsplash License](https://unsplash.com/license) |
| 演示短片 `demo/assets/bloom.mp4`、`bloom.webm`、`bloom-poster.jpg` | `demo/assets/`、`demo/screenshots/` | [MDN CC0 示例视频 `flower.mp4`](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4)，CC0 |
| 测试短片 `tests/fixtures/clip.mp4` | `tests/fixtures/` | 由上面 MDN CC0 示例视频循环拼接出的 60 秒测试片段；CC0 |
| 测试图片 `tests/fixtures/still-noise.png` | `tests/fixtures/` | 本项目用随机像素生成，仅测试用 |
| 文档截图 `docs/screenshots/*.png`、原型截图 `demo/screenshots/*.png` | `docs/`、`demo/` | 本项目界面截图（其中包含的演示素材适用上表对应许可） |

`@fontsource-variable/*` 与 `lucide-react` 的具体许可证文本随 npm 包分发，可在 `node_modules` 对应包目录的 `LICENSE` 文件中查看。
