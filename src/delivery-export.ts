import { StudioError } from './types.ts';
import type { DeliverableVersion } from './types.ts';

const html = (value: string) => value.replace(/[&<>"']/g, token => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;',
  '"': '&quot;', "'": '&#39;' }[token] ?? token));

export function exportDelivery(projectName: string, version: DeliverableVersion, content: string, format: string, locale = 'zh') {
  const en = locale === 'en';
  const label = en ? 'Delivery' : '交付';
  const title = projectName + ' · ' + label + ' v' + version.versionNo;
  const status = en
    ? { approved: 'Approved', pending: 'Awaiting review', rejected: 'Rejected' }[version.reviewStatus]
    : { approved: '审查通过', pending: '等待审查', rejected: '审查未通过' }[version.reviewStatus];
  const details = [
    (en ? 'Status: ' : '状态：') + status,
    (en ? 'Saved: ' : '保存时间：') + version.createdAt,
    ...(version.commitHash ? [(en ? 'Base commit: ' : '基准提交：') + version.commitHash] : []),
  ];
  const testLabel = en ? 'Validation' : '验证结果';
  const filesLabel = en ? 'Changed files' : '改动文件';
  const contentLabel = en ? 'Summary and result' : '交付内容';
  const fileLines = version.changedFiles.map(item => '[' + item.action + '] ' + item.path);
  const review = version.approvalMeta.review?.notes || '';
  const validation = [version.testSummary, review].filter(Boolean).join('\n');
  const filename = 'mesh-v' + version.versionNo;
  if (format === 'html') {
    const page = [
      '<!doctype html><html lang="' + (en ? 'en' : 'zh-CN') + '"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '<title>' + html(title) + '</title>',
      '<style>body{font:16px/1.65 system-ui,sans-serif;color:#183126;background:#f7fbf8;margin:0}main{max-width:980px;margin:3rem auto;padding:2rem;background:white;border:1px solid #d5e1d8;border-radius:14px}section{margin-top:2rem}pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}header{border-bottom:3px solid #1e7754}@media print{body{background:white}main{border:none;margin:0;padding:0}}</style>',
      '</head><body><main><header><h1>' + html(title) + '</h1><p>' + details.map(html).join('<br>') + '</p></header>',
      '<section><h2>' + contentLabel + '</h2><pre>' + html(content) + '</pre></section>',
      '<section><h2>' + filesLabel + '</h2><ul>' + fileLines.map(file => '<li>' + html(file) + '</li>').join('') + '</ul></section>',
      '<section><h2>' + testLabel + '</h2><pre>' + html(validation) + '</pre></section></main></body></html>',
    ].join('\n');
    return { content: page, filename: filename + '.html', mime: 'text/html; charset=utf-8' };
  }
  if (format === 'markdown') {
    const markdown = ['# ' + title, ...details.map(line => '- ' + line), '', '## ' + contentLabel, content,
      '', '## ' + filesLabel, ...fileLines.map(line => '- ' + line), '', '## ' + testLabel, validation, ''].join('\n');
    return { content: markdown, filename: filename + '.md', mime: 'text/markdown; charset=utf-8' };
  }
  if (format === 'ppt-outline') {
    const bullets = content.split(/\r?\n/).map(line => line.replace(/^\s*(?:#{1,6}|[-*+]|\d+\.)\s*/, '').trim())
      .filter(Boolean).slice(0, 12).map(line => '- ' + line.slice(0, 220));
    const outline = ['# ' + title, '', '## 1. ' + (en ? 'Overview' : '概览'), ...details.map(line => '- ' + line),
      '', '## 2. ' + contentLabel, ...bullets, '', '## 3. ' + filesLabel, ...fileLines.map(line => '- ' + line),
      '', '## 4. ' + testLabel, ...validation.split('\n').filter(Boolean).map(line => '- ' + line), ''].join('\n');
    return { content: outline, filename: filename + '-ppt-outline.md', mime: 'text/markdown; charset=utf-8' };
  }
  throw new StudioError('INVALID_INPUT', '请选择 HTML、Markdown 或 PPT 大纲。');
}
