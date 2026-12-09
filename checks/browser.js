import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const defaultExecutable = '/ms-playwright/chromium-1194/chrome-linux/chrome';

export function launchBrowser() {
  return chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE ?? defaultExecutable,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

async function viewReady(page, view) {
  await page.waitForFunction(
      name => document.querySelector('#view [role=alert]') ||
      (document.querySelector('#view')?.dataset.view === name && document.querySelector('#status').textContent === ''),
    view,
  );
  assert.equal(await page.locator('#view [role=alert]').count(), 0, await page.locator('#view').innerText());
}

async function browserSample(page, cdp, view) {
  const client = await page.evaluate(name => {
    const view = document.querySelector('#view');
    const bounds = view.getBoundingClientRect();
    return {
      resources: performance.getEntriesByType('resource').map(entry => ({
        path: new URL(entry.name).pathname,
        transfer: entry.transferSize,
        decoded: entry.decodedBodySize,
      })),
      mark: performance.getEntriesByName('workbench:' + name + ':ready').at(-1)?.startTime,
      layout: { width: bounds.width, height: bounds.height, view: view.dataset.view },
    };
  }, view);
  const { metrics } = await cdp.send('Performance.getMetrics');
  const duration = name => Math.round((metrics.find(metric => metric.name === name)?.value ?? 0) * 1000);
  const scripts = client.resources.filter(entry => entry.path.endsWith('.js') && entry.path.startsWith('/bundles/'));
  return {
    ...client,
    scripts,
    jsBytes: scripts.reduce((sum, script) => sum + script.transfer, 0),
    scriptMs: duration('ScriptDuration'),
    layoutMs: duration('LayoutDuration'),
    taskMs: duration('TaskDuration'),
  };
}

export async function inspectJourney(browser, origin, delivery, width = 1200) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    const page = await context.newPage();
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    await page.goto(origin + '/?delivery=' + delivery);
    await viewReady(page, 'overview');
    const initial = await browserSample(page, cdp, 'overview');
    const overview = await page.locator('#view tbody').first().innerText();
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    const editor = await browserSample(page, cdp, 'editor');

    const sequence = page.getByLabel('序列 heading', { exact: true });
    await sequence.fill('Control+KeyK KeyY');
    await page.getByRole('button', { name: '校验变更' }).click();
    await page.getByText('0 项新增 · 1 项修改 · 0 项删除').waitFor();
    const preview = await page.locator('#review-result').innerText();
    await page.getByRole('button', { name: '试按当前草稿' }).click();
    await viewReady(page, 'trial');
    const trial = await browserSample(page, cdp, 'trial');

    await page.getByRole('textbox', { name: '试按序列' }).fill('0 Control+KeyK\n120 KeyY');
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('插入标题').waitFor();
    const result = await page.locator('#trial-result').innerText();
    assert.deepEqual(faults, []);
    return { initial, editor, trial, business: { overview, preview, result } };
  } finally {
    await context.close();
  }
}

function newlyLoaded(earlier, current) {
  const earlierPaths = new Set(earlier.scripts.map(script => script.path));
  return current.scripts.filter(script => !earlierPaths.has(script.path)).map(script => script.path);
}

export function verifyParity(full, split) {
  assert.deepEqual(full.business, split.business);
  assert.equal(full.initial.layout.width, split.initial.layout.width);
  assert.equal(full.initial.layout.height, split.initial.layout.height);
  assert.equal(full.initial.scripts.length, 1);
  assert.equal(split.initial.scripts.length, 1);
  assert.ok(split.initial.jsBytes > 0 && split.initial.jsBytes < full.initial.jsBytes * 0.66);
  // Cold cache: the optional-delivery scripts before the first published
  // configuration is readable must stay under 12 KiB.
  assert.ok(split.initial.jsBytes < 12 * 1024, '按需版本首次加载脚本传输量超过 12 KiB');
  assert.deepEqual(newlyLoaded(full.initial, full.trial), []);
  assert.ok(newlyLoaded(split.initial, split.editor).some(path => path.includes('/editor-')));
  assert.ok(newlyLoaded(split.editor, split.trial).some(path => path.includes('/trial-view-')));
  assert.ok(!split.editor.scripts.some(script => script.path.includes('/trial-view-')));
  for (const stage of [full.initial, full.editor, full.trial, split.initial, split.editor, split.trial]) {
    assert.ok(Number.isFinite(stage.mark) && stage.mark > 0);
    assert.ok(stage.layout.height > 0);
  }
}

export async function verifyMigration(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  try {
    const page = await context.newPage();
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    await page.goto(origin + '/');
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'overview');
    await page.getByRole('button', { name: '便携演示' }).click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'overview' &&
      document.querySelector('#profile-subtitle')?.textContent.includes('便携'));
    await page.getByRole('button', { name: '迁移档案' }).click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'migration');
    await page.getByLabel('迁移来源').selectOption('studio:1');
    await page.getByRole('button', { name: '核对迁移' }).click();
    await page.waitForFunction(() => document.querySelector('#migration-result table'));
    const remaps = {
      notes: 'Control+Alt+KeyK', heading: 'Control+Alt+KeyK KeyT',
      layout: 'Control+Alt+KeyL', grid: 'Control+Alt+KeyL KeyG', speaker: 'Shift+F1',
    };
    for (const row of ['open', 'save', 'notes', 'heading', 'layout', 'grid', 'alignment',
      'next', 'previous', 'speaker', 'stop']) {
      const control = page.getByLabel('处理 ' + row, { exact: true });
      if (row === 'open' || row === 'alignment') {
        await control.selectOption('retire');
      } else if (remaps[row]) {
        await control.selectOption('remap');
        await page.getByLabel('换键序列 ' + row).fill(remaps[row]);
      } else {
        await control.selectOption('keep');
      }
    }
    await page.getByRole('button', { name: '核对迁移' }).click();
    await page.waitForFunction(() =>
      document.querySelector('#migration-result')?.innerText.includes('全部来源动作已核对'));
    const summary = await page.locator('#migration-result').innerText();
    await page.getByRole('button', { name: '试按候选' }).click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'trial');
    await page.getByRole('textbox', { name: '试按序列' }).fill('0 Control+Alt+KeyK\n120 KeyT');
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('插入标题').waitFor();
    const trial = await page.locator('#trial-result').innerText();
    await page.getByRole('button', { name: '迁移档案' }).click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'migration');
    await page.getByLabel('迁移来源').selectOption('studio:1');
    await page.getByRole('button', { name: '核对迁移' }).click();
    await page.waitForFunction(() =>
      document.querySelector('#migration-result')?.innerText.includes('全部来源动作已核对'));
    await page.getByPlaceholder('说明本次迁移的用途').fill('迁移桌面排版操作');
    await page.getByRole('button', { name: '发布迁移版本' }).click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'overview');
    await page.waitForFunction(() => document.querySelector('#profile-subtitle')?.textContent.includes('v2'));
    const overview = await page.locator('#view').innerText();
    assert.match(overview, /本次迁移记录/);
    assert.match(overview, /文稿工作室 v1/);
    assert.deepEqual(faults, []);
    return { summary: summary.split('\n').slice(0, 1).join(''), trial: trial.includes('插入标题'), overview };
  } finally {
    await context.close();
  }
}
