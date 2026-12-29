function escapeMarkdownHtml(text) {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char]
  );
}

function markdownLink(href) {
  try {
    const url = new URL(href);
    if (['https:', 'http:', 'mailto:'].includes(url.protocol)) {
      return url.href;
    }
  } catch {
    if (/^#[\w-]+$/u.test(href)) {
      return href;
    }
  }
  return null;
}

const markdownBlocks = new Map();
const blockSlots = new WeakMap();

function closedFence(raw) {
  const start = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  const end = /\n {0,3}(`{3,}|~{3,})[ \t]*\n*$/.exec(raw)?.[1];
  return start && end && end.startsWith(start);
}

window.marked.use({
  gfm: true,
  tokenizer: {
    emStrong: window.markedCjkFriendly().tokenizer.emStrong,
  },
  renderer: {
    code(token) {
      const slot = blockSlots.get(token);
      return slot === undefined ? false : `<div data-block="${slot}"></div>`;
    },
    html(token) {
      return escapeMarkdownHtml(token.text);
    },
    text(token) {
      // Marked assumes text inside raw HTML can be emitted verbatim. Our HTML is always inert.
      return token.escaped ? escapeMarkdownHtml(token.text) : false;
    },
    link(token) {
      const href = markdownLink(token.href);
      const label = this.parser.parseInline(token.tokens);
      if (!href) {
        return label;
      }
      return `<a href="${escapeMarkdownHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
    image(token) {
      const label = escapeMarkdownHtml(token.text || '图片');
      if (/^seed-image:[\w-]{1,64}$/.test(token.href)) {
        return `<span data-image-ref="${token.href.slice(11)}">${label}</span>`;
      }
      const href = markdownLink(token.href);
      if (!href) {
        return label;
      }
      return `<a href="${escapeMarkdownHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
  },
});

function copyTextButton(label, text, iconOnly = false, onCopied) {
  const btn = button(
    label,
    async () => {
      if (!navigator.clipboard) {
        throw new Error('无法访问剪贴板，请手动选择文字复制。');
      }
      await navigator.clipboard.writeText(text);
      if (onCopied) {
        onCopied(btn);
      } else {
        setStatus('已复制');
      }
    },
    'copy',
    iconOnly
  );
  return btn;
}

function showBlockSource(slot, source, reason) {
  slot.replaceChildren(
    createTextEl('div', reason, 'state-warn'),
    copyTextButton('复制源码', source),
    createTextEl('pre', source)
  );
}

function renderMarkdown(element, text, context) {
  const committed = context.phase === 'assistant';
  if (!committed && element.markdownSource === text && element.markdownPhase === context.phase) {
    return;
  }
  element.markdownSource = text;
  element.markdownPhase = context.phase;
  element.classList.add('markdown-body');
  const { tokens, html } = parseMarkdown(text, committed);
  element.innerHTML = html;
  if (committed) {
    renderImageReferences(element, context.aliases);
  }
  for (const slot of element.querySelectorAll('[data-block]')) {
    const index = Number(slot.dataset.block);
    const token = tokens[index];
    const key = JSON.stringify([context.sessionId, context.message.id, context.contentIndex, index]);
    slot.dataset.key = key;
    const render = markdownBlocks.get(token.lang.trim().toLowerCase());
    if (!closedFence(token.raw)) {
      showBlockSource(slot, token.text, '代码块尚未闭合，已保留源码。');
      continue;
    }
    try {
      render(slot, token.text, { ...context, key });
    } catch (error) {
      showBlockSource(slot, token.text, error.message);
    }
  }
  for (const table of element.querySelectorAll('table')) {
    const scroll = document.createElement('div');
    scroll.className = 'markdown-table';
    table.replaceWith(scroll);
    scroll.appendChild(table);
    if (committed) {
      scroll.tabIndex = 0;
      scroll.before(copyTextButton('复制表格', tableText(table)));
    }
  }
  if (committed) {
    for (const code of element.querySelectorAll('pre > code')) {
      const source = code.textContent.replace(/\n$/, '');
      code.parentElement.before(copyTextButton('复制代码', source));
      const language = code.className.match(/^language-([\w+#-]+)$/)?.[1];
      if (language && source.length < 32768) {
        void highlightCode(code, source, language, context.signal);
      }
    }
  }
}

function parseMarkdown(text, committed) {
  const tokens = window.marked.lexer(text);
  if (committed) {
    tokens.forEach((token, index) => {
      if (token.type === 'code' && markdownBlocks.has(token.lang?.trim().toLowerCase())) {
        blockSlots.set(token, index);
      }
    });
  }
  return { tokens, html: window.marked.parser(tokens) };
}

function tableText(table) {
  return Array.from(table.rows, (row) =>
    Array.from(row.cells, (cell) => {
      const text = cell.textContent.replace(/[\r\n\t]/g, ' ').trim();
      return /^[=+@\-＝＋＠－]/u.test(text) ? `'${text}` : text;
    }).join('\t')
  ).join('\n');
}

async function highlightCode(code, source, language, signal) {
  try {
    const { default: hljs } = await import('/assets/vendor/highlight.min.js');
    if (!signal.aborted && code.isConnected && hljs.getLanguage(language)) {
      code.innerHTML = hljs.highlight(source, { language }).value;
    }
  } catch (error) {
    if (!signal.aborted) {
      console.error('代码高亮失败', error);
      code.parentElement.before(createTextEl('span', '高亮不可用，已显示原文。', 'muted'));
    }
  }
}

let markdownDraftFrame = 0;
function renderMarkdownDraft(element, text) {
  if (markdownDraftFrame) {
    cancelAnimationFrame(markdownDraftFrame);
  }
  markdownDraftFrame = requestAnimationFrame(() => {
    if (!element.isConnected) {
      return;
    }
    const scroller = $('timelineScroll');
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
    renderMarkdown(element, text, { phase: 'draft' });
    if (atBottom) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });
}
