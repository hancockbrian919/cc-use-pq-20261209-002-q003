class ApiError extends Error {
  constructor(response, payload) {
    super(payload?.message ?? '工作台请求失败');
    this.status = response.status;
    this.code = payload?.code;
    this.details = payload?.details;
  }
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(response, payload);
  return payload;
}

function clientFor(id, signal) {
  const base = '/api/profiles/' + encodeURIComponent(id);
  return {
    read: version => request(base + (version === undefined ? '' : '?version=' + encodeURIComponent(version)), undefined, signal),
    history: () => request(base + '/history', undefined, signal),
    preview: body => request(base + '/preview', body, signal),
    publish: body => request(base + '/publish', body, signal),
    trial: body => request(base + '/trial', body, signal),
    migration: body => request(base + '/migration', body, signal),
    migrationTrial: body => request(base + '/migration-trial', body, signal),
    migrationPublish: body => request(base + '/migration-publish', body, signal),
    exportUrl: version => base + '/export?version=' + encodeURIComponent(version),
  };
}

const getCatalog = signal => request('/api/catalog', undefined, signal);
const getProfiles = signal => request('/api/profiles', undefined, signal);
const getHistory = (id, signal) =>
  request('/api/profiles/' + encodeURIComponent(id) + '/history', undefined, signal);

function node(tag, properties = {}, ...content) {
  const element = document.createElement(tag);
  for (const [property, value] of Object.entries(properties)) {
    if (property === 'className') element.className = value;
    else if (property.startsWith('on')) element.addEventListener(property.slice(2), value);
    else if (property !== 'list' && property in element) element[property] = value;
    else element.setAttribute(property, value);
  }
  element.append(...content.flat().filter(value => value !== null && value !== undefined));
  return element;
}

const heading = (title, detail) => node('header', { className: 'section-heading' },
  node('h2', {}, title),
  detail ? node('p', {}, detail) : null,
);

function select(label, options, value) {
  const field = node('select', { 'aria-label': label },
    options.map(option => node('option', { value: option.id }, option.label)));
  field.value = String(value);
  return field;
}

function table(headers, rows) {
  return node('div', { className: 'table-scroll' },
    node('table', {},
      node('thead', {}, node('tr', {}, headers.map(header => node('th', { scope: 'col' }, header)))),
      node('tbody', {}, rows.map(row => node('tr', {}, row.map(cell => node('td', {}, cell))))),
    ),
  );
}

function keySequence(sequence) {
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

const field = (label, input) => node('label', { className: 'field' }, node('span', {}, label), input);
const button = (label, click, className = '') => node('button', { type: 'button', onclick: click, className }, label);

function reportError(element, error) {
  element.replaceChildren(node('p', { className: 'notice error', role: 'alert' }, error.message));
  if (Array.isArray(error.details)) {
    element.append(node('ul', { className: 'notice error' },
      error.details.map(issue => node('li', {}, issue.rows.join(' / ') + ' · ' + issue.message))));
  }
}

function localDate(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(timestamp));
}

const decisionLabels = {
  keep: '沿用',
  remap: '换键',
  retire: '结束使用',
};

function migrationSummary(record) {
  if (!record.migration) return record.note;
  const decisions = record.migration.decisions;
  const counts = ['keep', 'remap', 'retire'].map(decision =>
    decisions.filter(item => item.decision === decision).length);
  return record.note + ' · 由 ' + record.migration.source.label + ' v' + record.migration.source.version +
    ' 迁移（沿用 ' + counts[0] + ' · 换键 ' + counts[1] + ' · 结束 ' + counts[2] + '）';
}

function migrationTable(version, labels) {
  const decisions = version.migration?.decisions ?? [];
  return table(
    ['来源动作', '来源组合', '决定', '目标组合', '目标绑定'],
    decisions.map(decision => [
      labels.action(decision.action) + ' · ' + labels.scope(decision.scope),
      decision.sourceSequence.length ? keySequence(decision.sourceSequence) : '—',
      decisionLabels[decision.decision] ?? decision.decision,
      decision.sequence.length ? keySequence(decision.sequence) : '—',
      decision.targetId + (decision.replaced.length ? ' · 替换 ' + decision.replaced.join(' / ') : ''),
    ]),
  );
}

async function renderOverview(context) {
  const { profile, api, openTrial, labels } = context;
  const history = await api.history();
  if (!context.active()) return;
  const { version } = profile;
  const links = node('div', { className: 'actions' },
    button('用此版本试按', () => openTrial(version.number)),
    button('从其他正式版本迁移', () => context.openMigration(version.number)),
    node('a', { className: 'button-link', href: api.exportUrl(version.number), download: '' }, '导出配置'),
  );
  const profileTable = table(
    ['动作', '生效场景', '物理键序列'],
    version.snapshot.bindings.map(binding => [
      labels.action(binding.action),
      labels.scope(binding.scope),
      keySequence(binding.sequence),
    ]),
  );
  const historyTable = table(
    ['版本', '发布时间', '说明', '配列', '导出'],
    history.map(record => [
      'v' + record.number,
      localDate(record.timestamp),
      migrationSummary(record),
      labels.device(record.device),
      node('a', { href: api.exportUrl(record.number), download: '' }, '导出 v' + record.number),
    ]),
  );
  context.mount.replaceChildren(
    heading('当前正式配置', '组合等待 ' + version.snapshot.gap + ' 毫秒'),
    links,
    version.snapshot.bindings.length ? profileTable : node('p', { className: 'notice' }, '此版本没有快捷绑定'),
    version.migration ? heading('本次迁移记录',
      '来源 ' + version.migration.source.label + ' v' + version.migration.source.version) : null,
    version.migration ? migrationTable(version, labels) : null,
    heading('发布记录'),
    historyTable,
  );
}

const views = {
  overview: async () => ({ render: renderOverview }),
  editor: () => import('./editor-ba82e3a2.js'),
  trial: () => import('./trial-view-bcadf726.js'),
  migration: () => import('./migration-view-7bf40caa.js'),
};

const sidebar = document.querySelector('#profiles');
const title = document.querySelector('#profile-title');
const subtitle = document.querySelector('#profile-subtitle');
const status = document.querySelector('#status');
const navigation = document.querySelector('#navigation');
const mount = document.querySelector('#view');
const drafts = new Map();
let controller;
let catalog;
let currentId;
let currentView = 'overview';
let trialVersion;
let trialDraft = false;
let migrationBaseline;
let migrationTrialBody;
let migrationDraft;

function labelFor(list, id) {
  return list.find(value => value.id === id)?.label ?? id;
}

function renderSidebar(profiles) {
  sidebar.replaceChildren(...profiles.map(profile => {
    const choose = button(profile.label, () => {
      currentId = profile.id;
      trialVersion = undefined;
      trialDraft = false;
      migrationTrialBody = undefined;
      migrationDraft = undefined;
      migrationBaseline = undefined;
      show('overview');
    }, 'profile-choice');
    choose.setAttribute('aria-current', String(profile.id === currentId));
    choose.append(node('span', {}, 'v' + profile.head + ' · ' + profile.count + ' 项绑定'));
    return choose;
  }));
}

function openTrial(version, draft = false) {
  trialVersion = version;
  trialDraft = draft;
  return show('trial');
}

function openMigration(version) {
  migrationBaseline = version;
  return show('migration');
}

function openMigrationTrial(body) {
  migrationTrialBody = body;
  return show('trial');
}

async function show(view) {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentView = view;
  const active = () => !signal.aborted;
  const api = clientFor(currentId, signal);
  const id = currentId;
  status.textContent = '正在加载';
  mount.replaceChildren();
  for (const item of navigation.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
  }
  try {
    const [profiles, profile, module] = await Promise.all([
      getProfiles(signal),
      api.read(),
      views[view](),
    ]);
    if (!active()) return;
    title.textContent = profile.label;
    subtitle.textContent = 'v' + profile.version.number + ' · ' + labelFor(catalog.devices, profile.version.snapshot.device);
    renderSidebar(profiles);
    const viewContext = {
      mount,
      api,
      catalog,
      profile,
      active,
      draft: drafts.get(id),
      draftTrial: trialDraft,
      trialVersion,
      migrationBaseline,
      migrationTrial: migrationTrialBody,
      migrationDraft,
      signal,
      labels: {
        action: action => labelFor(catalog.actions, action),
        scope: scope => labelFor(catalog.scopes, scope),
        device: device => labelFor(catalog.devices, device),
      },
      saveDraft: draft => drafts.set(id, draft),
      forgetDraft: () => drafts.delete(id),
      openTrial,
      openMigration,
      openMigrationTrial,
      rememberMigrationBaseline: version => { migrationBaseline = version; },
      rememberMigrationDraft: draft => { migrationDraft = draft; },
      published: () => show('overview'),
    };
    await module.render(viewContext);
    if (!active()) return;
    status.textContent = '';
    mount.dataset.view = view;
    performance.mark('workbench:' + view + ':ready');
  } catch (error) {
    if (!active()) return;
    status.textContent = '';
    reportError(mount, error);
  }
}

navigation.addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view && currentId && view !== currentView) {
    trialVersion = undefined;
    trialDraft = false;
    if (view !== 'migration') migrationTrialBody = undefined;
    show(view);
  }
});

try {
  const [masterCatalog, profiles] = await Promise.all([getCatalog(), getProfiles()]);
  catalog = masterCatalog;
  currentId = profiles[0]?.id;
  if (currentId) await show('overview');
  else status.textContent = '没有可用档案';
} catch (error) {
  reportError(mount, error);
}

export { getHistory as a, button as b, field as f, getProfiles as g, heading as h, keySequence as k, node as n, reportError as r, select as s, table as t };
