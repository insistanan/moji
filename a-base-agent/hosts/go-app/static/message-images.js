function messagePictures(message) {
  const pictures = new Map();
  function add(part) {
    const index = pictures.size + 1;
    pictures.set(part, {
      src: `${sessionPath(message.sessionId)}/messages/${encodeURIComponent(message.id)}/images/${index}`,
      alt: `图片 ${index}`,
      name: `image-${index}.${part.mimeType.slice(6)}`,
    });
  }
  for (const block of message.content) {
    if (block.type === 'image') {
      add(block);
    } else if (block.type === 'tool_result' && block.isError === false) {
      for (const part of block.content) {
        if (part.type === 'image') {
          add(part);
        }
      }
    }
  }
  return pictures;
}

function indexBranchImages(branch) {
  let uploads = [];
  const tools = new Map();
  const aliases = new Map();
  for (const message of branch) {
    if (message.role === 'user' && message.reference === undefined) {
      uploads = Array.from(messagePictures(message).values(), (image, i) => [`upload-${i + 1}`, image]);
    } else if (message.role === 'tool' && message.runId) {
      indexToolImages(message, tools);
    } else if (message.role === 'assistant') {
      aliases.set(message.id, new Map([...uploads, ...(tools.get(message.runId) || [])]));
    }
  }
  return aliases;
}

function indexToolImages(message, tools) {
  const pictures = messagePictures(message);
  for (const result of message.content) {
    if (
      result.type !== 'tool_result' ||
      !['workspace_image', 'workspace_image_ref'].includes(result.toolName) ||
      result.isError !== false ||
      result.content.length !== 2
    ) {
      continue;
    }
    const [caption, picture] = result.content;
    if (caption.type !== 'text' || picture.type !== 'image') {
      continue;
    }
    const ref = /^seed-image:(asset-[a-f0-9]{16})$/.exec(caption.text)?.[1];
    if (ref) {
      const assets = tools.get(message.runId) || new Map();
      assets.set(ref, assets.has(ref) ? null : pictures.get(picture));
      tools.set(message.runId, assets);
    }
  }
}

function imageView(item, group, alt = item?.alt) {
  const missing = () => createTextEl('span', `${alt} · 图片不可用`, 'muted');
  if (!item) {
    return missing();
  }
  const img = new Image();
  img.loading = 'lazy';
  img.alt = alt;
  const trigger = button('', () => openMediaViewer(trigger, group, group.indexOf(item)));
  trigger.className = 'picture-preview';
  trigger.dataset.media = item.src;
  trigger.setAttribute('aria-label', `放大查看 ${alt}`);
  img.onerror = () => trigger.replaceWith(missing());
  img.src = item.src;
  trigger.append(img);
  return trigger;
}

function renderImageReferences(element, aliases) {
  const nodes = Array.from(element.querySelectorAll('[data-image-ref]'));
  const group = [];
  for (const node of nodes) {
    if (node.closest('a')) {
      continue;
    }
    const source = aliases.get(node.dataset.imageRef);
    const item = source && { ...source, alt: node.textContent };
    if (item) {
      group.push(item);
    }
    node.replaceWith(imageView(item, group, node.textContent));
  }
}

seedViews.set('recommendations', (slot, view, context) => {
  viewItems(view.items, 1, 10);
  const pictures = view.items.map((item) => {
    viewFields(item, ['title', 'reason', 'imageRef', 'alt', 'sourceUrl']);
    viewText(item.title, 80);
    viewText(item.reason, 240);
    viewText(item.alt, 160, item.imageRef === undefined);
    if (item.imageRef !== undefined) {
      requireView(typeof item.imageRef === 'string' && /^(?:upload-[1-9]\d*|asset-[a-f0-9]{16})$/.test(item.imageRef));
    }
    const source = context.aliases.get(item.imageRef);
    return source && { ...source, alt: item.alt };
  });
  const group = pictures.filter(Boolean);
  const list = createTextEl('ol', '', 'recommendations');
  for (const [index, item] of view.items.entries()) {
    const row = document.createElement('li');
    if (item.imageRef) {
      row.append(imageView(pictures[index], group, item.alt));
    }
    const details = document.createElement('div');
    details.append(createTextEl('strong', item.title), createTextEl('div', item.reason));
    if (item.sourceUrl !== undefined) {
      viewText(item.sourceUrl, 2048);
      requireView(URL.canParse(item.sourceUrl), '来源地址无效。');
      const url = new URL(item.sourceUrl);
      requireView(url.protocol === 'https:' && !url.username && !url.password, '来源须使用 HTTPS 链接。');
      const link = createTextEl('a', url.host);
      link.href = url.href;
      link.rel = 'noopener noreferrer';
      link.target = '_blank';
      link.append(icon('arrow-up-right'));
      details.append(link);
    }
    row.append(details);
    list.append(row);
  }
  slot.append(createTextEl('strong', view.title, 'choice-title'), list);
});
