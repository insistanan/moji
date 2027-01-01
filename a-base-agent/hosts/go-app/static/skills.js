const skillApi = '/api/host/skills';
const analysisLabels = { pending: '待补全', running: '分析中', declined: '已拒绝', failed: '分析失败', done: '已分析' };
function createSkillCounts({ imported, enabled, loaded }) {
  const counts = createTextEl('div', '', 'skill-actions skill-counts');
  for (const [label, value] of [
    ['已导入', imported],
    ['已启用', enabled],
    ['本分支已加载', loaded],
  ]) {
    const item = createTextEl('span', label + ' ');
    item.append(createTextEl('b', value == null ? '—' : value.toLocaleString(), 'mono'));
    counts.append(item);
  }
  return counts;
}

async function manageSkills() {
  const body = sheet('技能库');
  const panel = createTextEl('div', '', 'skill-panel');
  body.append(panel);
  const actions = createTextEl('div', '', 'skill-actions');
  const search = document.createElement('input');
  search.placeholder = '搜索名称、描述、标签';
  const filter = (label, options) => {
    const select = document.createElement('select');
    select.append(new Option(label, ''));
    for (const name of new Set(options)) {
      if (name) {
        select.append(new Option(name, name));
      }
    }
    return select;
  };
  const rows = [];
  let page;
  do {
    page = await api(skillApi + '?limit=200&offset=' + rows.length);
    rows.push(...page.items);
  } while (rows.length < page.total);
  panel.append(createSkillCounts({ imported: rows.length, enabled: rows.filter((r) => r.enabled).length }));
  if (state.activeSessionId) {
    refreshCapabilities().catch(report);
  }
  const status = filter('全部状态', ['已启用', '已禁用', '有冲突', '待补全', '分析失败']);
  const source = filter(
    '全部来源',
    rows.flatMap((r) => r.sources)
  );
  const category = filter(
    '全部分类',
    rows.map((r) => r.category)
  );
  const selected = new Set();
  const list = createTextEl('div', '', 'skill-items');
  const save = async (names, changes) => {
    if (!names.length) {
      throw Error('请选择技能');
    }
    await api(skillApi, { method: 'PATCH', body: JSON.stringify({ names, ...changes }) });
    await manageSkills();
  };
  const upload = (folder) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = folder;
    if (!folder) {
      input.accept = '.md,.zip';
    }
    input.onchange = action(async () => {
      const files = Object.create(null);
      for (const file of input.files) {
        const data = await new Promise((ok, fail) => {
          const reader = new FileReader();
          reader.onload = () => ok(reader.result.split(',')[1]);
          reader.onerror = () => fail(reader.error);
          reader.readAsDataURL(file);
        });
        files[file.webkitRelativePath || file.name] = data;
      }
      await post(skillApi + '/import', { files });
      await manageSkills();
    });
    input.click();
  };

  async function detail(r) {
    const data = await api(skillApi + '/' + encodeURIComponent(r.name));
    const tags = field('标签', (r.tags || []).join(', '));
    const cat = field('分类', r.category);
    const desc = field('简述', r.description, true);
    const form = sheet(
      r.name,
      button('技能库', manageSkills, 'arrow-left'),
      createTextEl('p', r.sources.join(' · '), 'muted'),
      desc,
      cat,
      tags
    );
    form.append(
      button(
        '保存',
        () =>
          save([r.name], {
            manual: {
              tags: tags
                .querySelector('input')
                .value.split(/[,，]/)
                .map((v) => v.trim())
                .filter(Boolean),
              category: cat.querySelector('input').value.trim(),
              description: desc.querySelector('textarea').value.trim(),
            },
          }),
        'check'
      )
    );
    for (const c of data.library.conflicts || []) {
      const block = createTextEl('details', '');
      block.append(
        createTextEl('summary', '冲突 · ' + c.source),
        createTextEl('pre', c.definition.instructions),
        button('使用此版本', () => save([r.name], { use: c.source }))
      );
      form.append(block);
    }
    for (const suggestion of r.suggestions || []) {
      form.append(createTextEl('p', suggestion.name + ' · ' + suggestion.relation + ' · ' + suggestion.reason));
    }
    form.append(createTextEl('pre', data.definition.instructions));
  }
  const update = (changes) => save([...selected], changes);
  actions.append(
    button('导入文件', () => upload(false), 'file-text'),
    button('导入目录', () => upload(true), 'folder-open'),
    button(
      '刷新',
      async () => {
        await post(skillApi + '/sync');
        await manageSkills();
      },
      'refresh-cw'
    ),
    button('启用', () => update({ enabled: true }), 'check'),
    button('禁用', () => update({ enabled: false }), 'x'),
    button('重新分析', () => update({ retry: true }), 'sparkles')
  );
  const filters = createTextEl('div', '', 'skill-actions');
  filters.append(search, status, category, source);
  panel.append(actions, filters);
  for (const msg of Object.values(page.errors)) {
    panel.append(createTextEl('div', msg, 'state-err'));
  }

  const batch = await post(skillApi + '/analysis');
  if (batch.running) {
    panel.append(createTextEl('div', '正在分析…'));
    setTimeout(() => {
      if (panel.isConnected && $('sheet').open) {
        manageSkills().catch(report);
      }
    }, 1500);
  } else if (batch.limit) {
    const decide = async (approve) => {
      await post(skillApi + '/analysis', { id: batch.id, approve });
      await manageSkills();
    };
    panel.append(
      createTextEl('strong', '待批准 · ' + batch.limit + ' 项 · ' + (batch.model || '未配置模型')),
      createTextEl('div', batch.jobs.map((j) => j.name).join('、')),
      createTextEl('div', '发送简述、正文片段和相关候选简述，最多调用 ' + batch.limit + ' 次。', 'muted'),
      button('批准分析', () => decide(true), 'check'),
      button('拒绝', () => decide(false), 'x')
    );
  }
  panel.append(list);
  function matchesSkillFilter(r, label, progress) {
    if (status.value && ![label, progress, r.conflicts?.length ? '有冲突' : ''].includes(status.value)) {
      return false;
    }
    if ((category.value && category.value !== r.category) || (source.value && !r.sources.includes(source.value))) {
      return false;
    }
    return [r.name, r.description, ...(r.tags || [])].join(' ').toLowerCase().includes(search.value.toLowerCase());
  }

  function render() {
    list.replaceChildren();
    for (const r of rows) {
      const label = r.enabled ? '已启用' : '已禁用';
      const progress = analysisLabels[r.status] || '';
      if (!matchesSkillFilter(r, label, progress)) {
        continue;
      }
      const row = createTextEl('div', '', 'skill-row');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(r.name);
      check.setAttribute('aria-label', r.name);
      check.onchange = () => (check.checked ? selected.add(r.name) : selected.delete(r.name));
      const info = button(r.name, () => detail(r));
      info.append(
        createTextEl(
          'small',
          [r.category, progress, r.conflicts?.length ? '有冲突' : '', r.error].filter(Boolean).join(' · '),
          'muted'
        )
      );
      row.append(
        check,
        info,
        button(label, () => save([r.name], { enabled: !r.enabled }), r.enabled ? 'circle-check' : 'circle')
      );
      list.append(row);
    }
    if (!list.childElementCount) {
      list.textContent = '暂无技能';
    }
  }
  filters.oninput = render;
  render();
}
$('skills').onclick = action(manageSkills);
