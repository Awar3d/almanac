// Мини-markdown: безопасный рендер ответа и очистка текста для озвучки.

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inline(s) {
  // s уже экранирован
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

export function renderMarkdown(src) {
  const lines = String(src || '').replace(/\r/g, '').split('\n');
  let html = '';
  let para = [];
  let list = null; // 'ul' | 'ol'
  let code = null;

  const flushPara = () => {
    if (para.length) html += '<p>' + inline(esc(para.join('\n'))).replace(/\n/g, '<br>') + '</p>';
    para = [];
  };
  const closeList = () => {
    if (list) html += `</${list}>`;
    list = null;
  };

  for (const line of lines) {
    if (code !== null) {
      if (/^\s*```/.test(line)) {
        html += '<pre><code>' + esc(code.join('\n')) + '</code></pre>';
        code = null;
      } else code.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) { flushPara(); closeList(); code = []; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) { flushPara(); closeList(); html += `<h4>${inline(esc(h[2]))}</h4>`; continue; }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const type = ul ? 'ul' : 'ol';
      if (list !== type) { closeList(); html += `<${type}>`; list = type; }
      html += '<li>' + inline(esc((ul || ol)[1])) + '</li>';
      continue;
    }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    closeList();
    para.push(line);
  }
  if (code !== null) html += '<pre><code>' + esc(code.join('\n')) + '</code></pre>';
  flushPara();
  closeList();
  return html;
}

/** Текст без разметки — то, что читает голос. */
export function stripMarkdown(src) {
  return String(src || '')
    .replace(/\r/g, '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#{1,6}\s+/gm, '')
    .replace(/^[ \t]*>\s?/gm, '')
    .replace(/^[ \t]*[-*•]\s+/gm, '')
    .replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (m, inner) => inner.split('|').map((c) => c.trim()).filter(Boolean).join(', ') + '.')
    .replace(/\*\*|__|~~/g, '')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/^[ \t]*---+[ \t]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Название трека = вопрос (одной строкой). */
export function trackTitle(t) {
  const q = stripMarkdown(t?.question || '').replace(/\s+/g, ' ').trim();
  if (q) return q.length > 140 ? q.slice(0, 139) + '…' : q;
  return t?.imageCount ? 'Вопрос по фото' : 'Без названия';
}
