const seedViews = new Map();

function requireView(condition, reason = '卡片内容不符合格式要求。') {
  if (!condition) {
    throw new Error(reason);
  }
}

function viewFields(value, names) {
  requireView(value && typeof value === 'object' && !Array.isArray(value));
  requireView(
    Object.keys(value).every((key) => names.includes(key)),
    '卡片含有不支持的字段。'
  );
}

function viewText(value, max, optional = false) {
  if (optional && value === undefined) {
    return;
  }
  requireView(
    typeof value === 'string' &&
      value.trim() &&
      Array.from(value).length <= max &&
      !/[\p{Cc}\p{Bidi_Control}\u200b\ufeff]/u.test(value),
    '请检查卡片文字的长度和格式。'
  );
}

function viewItems(value, min, max) {
  requireView(Array.isArray(value) && value.length >= min && value.length <= max, `此处需要 ${min} 至 ${max} 项。`);
}

markdownBlocks.set('seed-view', (slot, source, context) => {
  requireView(new TextEncoder().encode(source).length <= 12288, '卡片内容超过 12 KiB，请拆分。');
  let view;
  try {
    view = JSON.parse(source);
  } catch {
    throw new Error('卡片的 JSON 格式有误。');
  }
  const render = seedViews.get(view?.kind);
  requireView(view?.v === 1 && render, '暂不支持此卡片类型或版本。');
  const fields = ['v', 'kind', 'title', 'items'];
  if (view.kind === 'steps') {
    fields.push('repeatLabel');
  }
  viewFields(view, fields);
  viewText(view.title, 80);
  render(slot, view, context, source);
});

seedViews.set('steps', (slot, view) => {
  viewItems(view.items, 2, 8);
  viewText(view.repeatLabel, 40, true);
  const steps = createTextEl('ol', '', 'seed-steps');
  const lines = [view.title];
  view.items.forEach((item, index) => {
    viewFields(item, ['title', 'detail']);
    viewText(item.title, 40);
    viewText(item.detail, 160, true);
    const row = document.createElement('li');
    row.append(createTextEl('strong', item.title));
    if (item.detail) {
      row.append(createTextEl('div', item.detail));
    }
    if (index + 1 < view.items.length) {
      row.append(icon('chevron-down'));
    }
    steps.append(row);
    lines.push(`${index + 1}. ${item.title}${item.detail ? ' — ' + item.detail : ''}`);
  });
  const head = createTextEl('div', '', 'media-actions');
  slot.append(head, steps);
  if (view.repeatLabel) {
    const repeat = createTextEl('div', view.repeatLabel, 'row state-ok');
    repeat.prepend(icon('rotate-ccw'));
    slot.append(repeat);
    lines.push(view.repeatLabel);
  }
  head.append(createTextEl('strong', view.title), copyTextButton('复制为文本', lines.join('\n')));
});
