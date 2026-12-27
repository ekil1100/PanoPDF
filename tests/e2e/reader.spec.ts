import { _electron as electron, chromium, expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { encryptedFixture, fixturePassword, readerFixture, scannedFixture } from './fixtures';

let directory: string;
let application: ElectronApplication | undefined;
let documentA: string;
let documentB: string;
const initialPosition = {
  page: 1,
  scale: 1,
  layout: 'horizontal',
  columns: 1,
  zoomMode: 'custom',
  fitPages: 1,
  scrollInput: 'auto',
};

test.beforeEach(async () => {
  directory = await realpath(await mkdtemp(path.join(tmpdir(), 'panopdf-e2e-')));
  documentA = path.join(directory, 'a.pdf');
  documentB = path.join(directory, 'b.pdf');
  const data = await readerFixture();
  await writeFile(documentA, data);
  await writeFile(documentB, data);
});

test.afterEach(async () => {
  if (application) {
    await application
      .evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      })
      .catch(() => {});
    await application.close().catch(() => {});
    application = undefined;
  }
  await rm(directory, { recursive: true, force: true });
});

async function launch(file?: string): Promise<Page> {
  const env: NodeJS.ProcessEnv = { ...process.env, PANO_TEST_MODE: '1', PANO_USER_DATA: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.PANO_DEV_SERVER_URL;
  application = await electron.launch({
    args: ['.', ...(file ? [file] : [])],
    env: Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
  });
  const page = await application.firstWindow();
  // Electron handles beforeunload without a browser confirmation; prevent Playwright's auto-dismiss race.
  page.on('dialog', (dialog) => {
    if (dialog.type() !== 'beforeunload') void dialog.dismiss();
  });
  await expect(page.locator('#nativeShell')).toHaveAttribute('data-mounted', 'true');
  await expect(page.locator('#fileMenuButton, #fileMenu')).toHaveCount(0);
  return page;
}
async function clickToolbar(page: Page, id: string) {
  const target = page.locator(`#${id}`);
  const box = (await target.boundingBox())!;
  // Hidden chrome lets the PDF receive pointer events; move first to reveal it.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('.app-header')).toHaveCSS('opacity', '1');
  await expect(page.locator('.app-header')).toHaveCSS('pointer-events', 'auto');
  await target.click();
}

async function choose(page: Page, id: string, value: string) {
  await clickToolbar(page, id);
  await page.locator(`[role="option"][data-value="${value}"]`).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

async function jump(page: Page, target: number) {
  await page.locator('#pageNumber').fill(String(target));
  await page.locator('#pageNumber').press('Enter');
  await expect(page.locator('#pageNumber')).toHaveValue(String(target));
}

test('NSH controls drive the real reader and reopen a recent file', async () => {
  const page = await launch(documentA);
  const shell = page.frameLocator('#nativeShell > iframe');
  const press = (name: string) => shell.getByRole('button', { name, exact: true }).click();
  await expectRendered(page);
  await press('下一页');
  await expect(page.locator('#pageNumber')).toHaveValue('2');
  await press('上一页');
  await expect(page.locator('#pageNumber')).toHaveValue('1');
  const jumpTo = shell.getByRole('textbox', { name: '跳转页码' });
  await jumpTo.fill('5');
  await jumpTo.press('Enter');
  await expect(page.locator('#pageNumber')).toHaveValue('5');
  await press('搜索');
  await expect(page.locator('#searchQuery')).toBeFocused();
  await press('目录');
  await expect(page.locator('#outlineTab')).toHaveAttribute('aria-selected', 'true');
  await press('目录');
  await expect(page.locator('#sidebar')).toBeHidden();
  await press('高级阅读工具');
  await expect(page.locator('.app-header')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Escape');
  await expect(page.locator('.app-header')).toHaveCSS('opacity', '0');
  const zoom = page.locator('#zoomPercent');
  const initial = await zoom.inputValue();
  await press('放大');
  await expect(zoom).not.toHaveValue(initial);
  await press('适应高度');
  await expect(zoom).toHaveValue(initial);
  await press('切换横向和纵向布局');
  await expect(page.locator('#viewerContainer')).toHaveAttribute('data-layout', 'vertical');
  await press('关闭文档');
  await press('a.pdf');
  await expectRendered(page);
});

test('offline desktop reading, selection, search, outline, layouts, and restoration', async ({}, testInfo) => {
  const page = await launch(documentA);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await expect(page.locator('#pageTotal')).toHaveText('/ 12');
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await choose(page, 'zoomMode', 'pages-3');
  await expect(page.locator('#viewer .page canvas').first()).toBeVisible();
  await expect(page.locator('#viewer .textLayer').first()).toContainText('panorama');
  await expect(page.locator('#viewer .textLayer').first()).toBeVisible();
  expect(
    await page.evaluate(() => {
      const layer = document.querySelector('#viewer .textLayer')!;
      const range = document.createRange();
      range.selectNodeContents(layer);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const text = selection.toString();
      selection.removeAllRanges();
      return text;
    }),
  ).toContain('panorama');
  const center = await page.evaluate(() => {
    const container = document.getElementById('viewerContainer')!;
    const host = container.getBoundingClientRect();
    const first = document.querySelector('#viewer .page')!.getBoundingClientRect();
    return Math.abs(host.top + container.clientHeight / 2 - (first.top + first.bottom) / 2);
  });
  expect(center).toBeLessThan(2);

  // Every renderer asset is local, including the annotation images and WASM.
  const assets = await page.evaluate(async () =>
    Promise.all(
      [
        'pdfjs/images/annotation-comment.svg',
        'pdfjs/wasm/openjpeg.wasm',
        'pdfjs/standard_fonts/FoxitSerif.pfb',
      ].map(async (url) => {
        const response = await fetch(url);
        return {
          ok: response.ok,
          length: (await response.arrayBuffer()).byteLength,
          type: response.headers.get('content-type'),
        };
      }),
    ),
  );
  expect(assets.every((asset) => asset.ok && asset.length > 0)).toBe(true);
  expect(assets[0].type).toBe('image/svg+xml');
  expect(
    await page.evaluate(() => ({ node: typeof (window as any).require, bridge: !!window.panopdf })),
  ).toEqual({ node: 'undefined', bridge: true });

  await clickToolbar(page, 'searchToggle');
  await page.locator('#searchQuery').fill('panorama');
  await expect(page.locator('#findCount')).toContainText('/ 12 处');
  await page.locator('#nextFind').click();
  await expect(page.locator('#findCount')).toHaveText('2 / 12 处');
  await page.locator('#searchQuery').fill('missing-search-phrase');
  await expect(page.locator('#findCount')).toHaveText('未找到匹配');
  await expect(page.locator('#nextFind')).toBeDisabled();
  await page.locator('#outlineTab').click();
  await page.getByRole('button', { name: 'Chapter four', exact: true }).click();
  await expect(page.locator('#pageNumber')).toHaveValue('4');
  await page.locator('#closePanel').click();

  await choose(page, 'layoutMode', 'vertical');
  await page.locator('#columns').fill('3');
  await page.locator('#columns').press('Enter');
  await jump(page, 1);
  const rows = await page
    .locator('#viewer .page')
    .evaluateAll((pages) => pages.slice(0, 4).map((page) => page.getBoundingClientRect().top));
  expect(rows[0]).toBeCloseTo(rows[1]);
  expect(rows[1]).toBeCloseTo(rows[2]);
  expect(rows[3]).toBeGreaterThan(rows[2]);
  await page.screenshot({ path: testInfo.outputPath('vertical.png') });

  await choose(page, 'layoutMode', 'horizontal');
  await page.locator('#zoomPercent').fill('55%');
  await page.locator('#zoomPercent').press('Enter');
  await jump(page, 7);
  await page.screenshot({ path: testInfo.outputPath('horizontal.png') });
  await closeDocument(page);
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
  await page.frameLocator('#nativeShell > iframe').getByRole('button', { name: /a.pdf/ }).click();
  await expect(page.locator('#pageNumber')).toHaveValue('7');
  await expect(page.locator('#zoomPercent')).toHaveValue('55%');
  expect(errors).toEqual([]);
});

for (const width of [800, 849, 850, 851, 1440]) {
  test(`toolbar leaves sidebar and PDF reachable at ${width}px`, async ({}, testInfo) => {
    const page = await launch(documentA);
    await application!.evaluate(
      ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]!.setContentSize(width, 700),
      width,
    );
    await expectRendered(page);
    const toolbar = page.locator('.app-header');
    const hide = async () => {
      await page.locator('#viewerContainer').focus();
      await page.mouse.move(width - 40, 500);
      await expect(toolbar).toHaveCSS('opacity', '0');
      await expect(toolbar).toHaveCSS('pointer-events', 'none');
    };
    const reveal = async () => {
      const box = (await toolbar.boundingBox())!;
      await page.mouse.move(box.x + box.width - 20, box.y + 16);
      await expect(toolbar).toHaveCSS('opacity', '1');
    };
    const clickCenter = async (selector: string) => {
      const target = page.locator(selector);
      expect(
        await target.evaluate((node) => {
          const r = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
      ).toBe(true);
      const r = (await target.boundingBox())!;
      await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
    };
    for (const sidebarOpen of [false, true]) {
      if (sidebarOpen)
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
      await hide();
      await page.keyboard.press('Shift+Tab');
      await expect(toolbar).toHaveCSS('opacity', '1');
      expect(
        await page
          .locator('#readerToolbar')
          .evaluate((node) => node.contains(document.activeElement)),
      ).toBe(true);
      await hide();
      const geometry = await page.evaluate(() => {
        const header = document.querySelector('.app-header')!.getBoundingClientRect();
        const reader = document.querySelector('#readingArea')!.getBoundingClientRect();
        return {
          fits: header.left >= reader.left && header.right <= reader.right,
          hiddenHit: !!document
            .elementFromPoint(header.left + 20, header.top + 20)
            ?.closest('#viewerContainer'),
        };
      });
      expect(geometry).toEqual({ fits: true, hiddenHit: true });
      await page.screenshot({ path: testInfo.outputPath(`sidebar-${sidebarOpen}-hidden.png`) });
      await reveal();
      await page.screenshot({ path: testInfo.outputPath(`sidebar-${sidebarOpen}-shown.png`) });
      const layoutBox = (await page.locator('#layoutMode').boundingBox())!;
      await page.mouse.move(layoutBox.x + 16, layoutBox.y + 16);
      await expect(toolbar).toHaveCSS('opacity', '1');
      await page.locator('#layoutMode').click();
      await expect(page.getByRole('listbox')).toBeVisible();
      await page.mouse.move(width - 40, 500);
      await expect(toolbar).toHaveCSS('opacity', '1');
      await page.keyboard.press('Escape');
      await expect(page.locator('#layoutMode')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.locator('#scrollInput')).toBeFocused();
      await expect(toolbar).toHaveCSS('opacity', '1');
      await choose(page, 'layoutMode', 'vertical');
      await expect(page.locator('#columns')).toBeVisible();
      await choose(page, 'layoutMode', 'horizontal');
      if (sidebarOpen) {
        for (const shown of [false, true]) {
          await hide();
          if (shown) await page.locator('#pageNumber').focus();
          await clickCenter('#outlineTab');
          await expect(page.locator('#outlineTab')).toHaveAttribute('aria-selected', 'true');
          if (shown) await page.locator('#pageNumber').focus();
          await clickCenter('#searchTab');
          await expect(page.locator('#searchQuery')).toBeVisible();
          await page.locator('#searchQuery').fill('panorama');
          await expect(page.locator('#findCount')).toContainText('/ 12 处');
          if (shown) await page.locator('#pageNumber').focus();
          await clickCenter('#closePanel');
          await expect(page.locator('#sidebar')).toBeHidden();
          await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
        }
        await clickCenter('#outlineTab');
        await page.getByRole('button', { name: 'Chapter four', exact: true }).click();
        await expect(page.locator('#pageNumber')).toHaveValue('4');
        await clickCenter('#closePanel');
      }
    }
    await page.locator('#pageNumber').focus();
    await jump(page, 1);
    await hide();
    const text = page.locator('#viewer .textLayer span').filter({ hasText: 'A panorama' }).first();
    const textBox = (await text.boundingBox())!;
    const headerBox = (await toolbar.boundingBox())!;
    // Start within the line so the drag crosses glyphs even at small fit-height scales.
    await page.mouse.move(textBox.x + textBox.width / 2, textBox.y + textBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(headerBox.x + 20, headerBox.y + 20, { steps: 5 });
    await expect(toolbar).toHaveCSS('opacity', '0');
    expect(await page.evaluate(() => window.getSelection()?.toString().length)).toBeGreaterThan(0);
    await page.mouse.up();
    await text.dblclick();
    expect(await page.evaluate(() => window.getSelection()?.toString().length)).toBeGreaterThan(0);
    await expect(toolbar).toHaveCSS('opacity', '0');
    const before = await page.locator('#viewerContainer').evaluate((node) => node.scrollLeft);
    await page.mouse.wheel(500, 0);
    await expect
      .poll(() => page.locator('#viewerContainer').evaluate((node) => node.scrollLeft))
      .toBeGreaterThan(before);
  });
}

test('floating chrome reveals on hover and focus without reducing the reading area', async () => {
  const page = await launch(documentA);
  await application!.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.setPosition(0, 0);
    window.setContentSize(1000, 700);
  });
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await page.locator('#viewerContainer').focus();
  await page.mouse.move(400, 300);
  const toolbar = page.locator('.app-header');
  const footer = page.locator('.statusbar');
  await expect(toolbar).toHaveCSS('opacity', '0');
  await expect(footer).toHaveCSS('opacity', '0');
  await expect(page.locator('#filename, #windowControls, #storageStatus')).toHaveCount(0);
  await expect(page.locator('#titlebar')).toBeVisible({ visible: process.platform === 'darwin' });
  expect(
    await application!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.getTitle(),
    ),
  ).toBe('a.pdf');
  const before = await page.locator('#readingArea').boundingBox();
  expect(before).not.toBeNull();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const titlebarHeight = (process.platform === 'darwin' ? 32 : 0) + 50;
  expect(before!.y).toBe(titlebarHeight);
  expect(before!.height).toBe(viewport.height - titlebarHeight);
  const toolbarBox = (await toolbar.boundingBox())!;
  await page.mouse.move(toolbarBox.x + toolbarBox.width - 20, toolbarBox.y + 16);
  await expect(toolbar).toHaveCSS('opacity', '1');
  await page.mouse.move(400, 300);
  await expect(toolbar).toHaveCSS('opacity', '0');
  await page.locator('#pageNumber').focus();
  await expect(toolbar).toHaveCSS('opacity', '1');
  await page.locator('#viewerContainer').focus();
  await footer.hover();
  await expect(footer).toHaveCSS('opacity', '1');
  await expect(page.locator('#documentStatus')).toHaveText(/第 1 \/ 12 页 · \d+%/);
  expect(await page.locator('#readingArea').boundingBox()).toEqual(before);
  await page.mouse.move(400, 300);
  await expect(footer).toHaveCSS('opacity', '0');
});

test('native frame reader uses the full content width and fits the requested pages', async ({}, testInfo) => {
  const page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  const drag = page.locator('#windowDragRegion');
  await expect(drag).toHaveCount(0);
  await page.locator('#viewerContainer').focus();
  await expect.soft(page.locator('#viewerContainer')).toHaveCSS('outline-style', 'none');
  const geometry = await page.evaluate(() => {
    const container = document.getElementById('viewerContainer')!;
    const bounds = container.getBoundingClientRect();
    return {
      left: bounds.left,
      right: innerWidth - bounds.right,
      overflow: getComputedStyle(container).overflowX,
      documentWidth: document.documentElement.scrollWidth,
      windowWidth: innerWidth,
    };
  });
  expect(geometry.left).toBe(0);
  expect(geometry.right).toBe(0);
  expect(geometry.overflow).toBe('auto');
  expect(geometry.documentWidth).toBe(geometry.windowWidth);
  const frame = await application!.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    return { outer: window.getBounds(), content: window.getContentBounds() };
  });
  if (process.platform === 'darwin') {
    await expect(page.locator('#titlebar')).toHaveCSS('background-color', 'rgb(231, 233, 237)');
    await expect(page.locator('#titlebar')).toHaveCSS('-webkit-app-region', 'drag');
    await expect(page.locator('#titlebar')).toHaveText('a.pdf');
  } else {
    expect(frame.outer.height).toBeGreaterThan(frame.content.height);
  }
  await choose(page, 'zoomMode', 'pages-2');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const container = document.getElementById('viewerContainer')!.getBoundingClientRect();
        const pages = [...document.querySelectorAll('#viewer .page')].slice(0, 2);
        return (
          pages.length === 2 &&
          pages.every((node) => {
            const page = node.getBoundingClientRect();
            return (
              page.left >= container.left &&
              page.right <= container.right &&
              page.top >= container.top &&
              page.bottom <= container.bottom
            );
          })
        );
      }),
    )
    .toBe(true);
  await page.locator('#viewerContainer').focus();
  await page.mouse.move(400, 300);
  await page.screenshot({ path: testInfo.outputPath('native-frame-reader-edges.png') });
});

test('shadcn window controls stay circular and invoke native fullscreen', async () => {
  test.skip(process.platform !== 'darwin', 'Custom titlebar is macOS-only');
  const page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  for (const id of ['closeWindow', 'minimizeWindow', 'maximizeWindow']) {
    const button = page.locator(`#${id}`);
    await expect(button).toHaveClass(/ui-base/);
    const box = await button.boundingBox();
    expect(box!.width).toBe(12);
    expect(box!.height).toBe(12);
    await expect(button).toHaveCSS('border-radius', '50%');
    await expect(button).toHaveCSS('-webkit-app-region', 'no-drag');
  }
  await page.locator('#maximizeWindow').click();
  await expect
    .poll(() => page.evaluate(() => window.panopdf!.getWindowState()))
    .toMatchObject({ fullscreen: true });
  await expect(page.locator('#titlebar')).toBeHidden();
  await application!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setFullScreen(false),
  );
  await expect(page.locator('#titlebar')).toBeVisible();
});

test('shadcn selects and tabs preserve keyboard navigation, focus and reading state', async () => {
  const page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect(page.locator('#readerToolbar select')).toHaveCount(0);
  const layout = page.locator('#layoutMode');
  await layout.focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.mouse.move(400, 500);
  await expect(page.locator('.app-header')).toHaveCSS('opacity', '1');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(layout).toContainText('纵向滚动');
  await expect(layout).toBeFocused();
  await expect(page.locator('#columnsControl')).toBeVisible();
  await expect(page.locator('#scrollInput')).toBeHidden();
  await choose(page, 'layoutMode', 'horizontal');
  await clickToolbar(page, 'scrollInput');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(page.locator('#scrollInput')).toBeFocused();
  await choose(page, 'zoomMode', 'pages-2');
  await choose(page, 'zoomMode', 'actual');
  await expect(page.locator('#zoomPercent')).toHaveValue('100%');
  await expect(page.locator('#zoomMode')).toContainText('自定义缩放');
  await choose(page, 'zoomMode', 'pages-2');
  await choose(page, 'zoomMode', 'custom');
  await expect(page.locator('#zoomPercent')).toBeFocused();
  await expect(page.locator('#zoomMode')).toContainText('容纳 2 页');
  await clickToolbar(page, 'outlineToggle');
  await page.locator('#outlineTab').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#searchTab')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#searchTab')).toBeFocused();
  await page.getByLabel('在文档中查找', { exact: true }).fill('panorama');
  await expect(page.locator('#findCount')).toContainText('/ 12 处');
  await page.locator('#searchTab').focus();
  await page.keyboard.press('Home');
  await expect(page.locator('#outlineTab')).toBeFocused();
  await expect(page.locator('#searchPanel')).toBeHidden();
  await page.keyboard.press('End');
  await expect(page.locator('#searchTab')).toBeFocused();
  await expect(page.locator('#searchQuery')).toHaveValue('panorama');
  const panelId = await page.locator('#searchTab').getAttribute('aria-controls');
  expect(panelId).toBe('searchPanel');
  await layout.focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await expect(page.locator('#sidebar')).toBeVisible();
});

test('shadcn zoom options disable page counts unavailable in a short document', async () => {
  await writeFile(documentA, await scannedFixture());
  const page = await launch(documentA);
  await expect(page.locator('#pageTotal')).toHaveText('/ 3');
  await clickToolbar(page, 'zoomMode');
  await expect(page.locator('[role="option"][data-value="pages-4"]')).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('End');
  await expect(page.locator('[role="option"][data-value="actual"]')).toHaveAttribute(
    'data-highlighted',
    '',
  );
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('[role="option"][data-value="pages-3"]')).toHaveAttribute(
    'data-highlighted',
    '',
  );
  await page.keyboard.press('Enter');
  await expect(page.locator('#zoomMode')).toContainText('容纳 3 页');
});

test('queued native reopening preserves newer unsaved reading position', async () => {
  const id = randomUUID();
  const settingsPath = path.join(directory, 'settings.json');
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      recents: [{ id, path: documentA, lastOpened: Date.now(), position: initialPosition }],
    }),
  );
  const page = await launch();
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect
    .poll(async () => JSON.parse(await readFile(settingsPath, 'utf8')).recents[0].position?.page)
    .toBe(1);
  await application!.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const send = contents.send.bind(contents);
    (globalThis as any).testNativeEvents = [];
    contents.send = (channel, ...args) => {
      if (channel === 'pano:file') (globalThis as any).testNativeEvents.push(args[0].name);
      return send(channel, ...args);
    };
  });
  const busyStarted = page.waitForEvent('console', {
    predicate: (message) => message.text() === 'Test renderer busy',
  });
  const busy = page.evaluate(() => {
    const input = document.getElementById('pageNumber') as HTMLInputElement;
    input.value = '7';
    input.dispatchEvent(new Event('change'));
    console.log('Test renderer busy');
    // Model a complex PDF long task while the main process handles OS open events.
    const until = performance.now() + 1500;
    while (performance.now() < until) {
      /* Keep the renderer occupied. */
    }
  });
  await busyStarted;
  await application!.evaluate(
    ({ app }, files) => {
      for (const file of files) app.emit('open-file', { preventDefault() {} }, file);
    },
    [documentB, documentA],
  );
  await busy;
  await expect
    .poll(() => application!.evaluate(() => (globalThis as any).testNativeEvents))
    .toEqual(['b.pdf', 'a.pdf']);
  await expect(page).toHaveTitle('a.pdf');
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect(page.locator('#pageNumber')).toHaveValue('7');
  await expect
    .poll(
      async () =>
        JSON.parse(await readFile(settingsPath, 'utf8')).recents.find(
          (entry: { id: string }) => entry.id === id,
        ).position.page,
    )
    .toBe(7);
});

test('quitting immediately after navigation flushes the final position', async () => {
  const page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await jump(page, 8);
  const closed = application!.waitForEvent('close');
  await application!.evaluate(({ app }) => {
    setTimeout(() => app.quit(), 0);
  });
  await closed;
  application = undefined;
  const settings = JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8'));
  expect(
    settings.recents.find((entry: { path: string }) => entry.path === documentA).position.page,
  ).toBe(8);
});

async function quitApplication() {
  const closing = application!.waitForEvent('close');
  await application!.evaluate(({ app }) => {
    setTimeout(() => app.quit(), 0);
  });
  await closing;
  application = undefined;
}
async function seedRecent(file: string, page = 1) {
  await writeFile(
    path.join(directory, 'settings.json'),
    JSON.stringify({
      version: 1,
      hasLaunched: true,
      recents: [
        {
          id: randomUUID(),
          path: file,
          lastOpened: Date.now(),
          position: { ...initialPosition, page },
        },
      ],
    }),
  );
}

test('welcome screen keeps only the dropzone, shortcut and recent files across launches', async ({}, testInfo) => {
  let page = await launch();
  await expect(page.locator('#emptyTitle, #welcomeGuide, #welcomeIntro, #privacyNote')).toHaveCount(
    0,
  );
  await expect(page.locator('.mac-titlebar-title')).toBeHidden();
  const home = page.locator('#nativeShell');
  await expect(home).toBeVisible();
  await expect(
    page
      .frameLocator('#nativeShell > iframe')
      .getByText(process.platform === 'darwin' ? '⌘ O' : 'Ctrl O'),
  ).toBeVisible();
  await expect(
    page.frameLocator('#nativeShell > iframe').getByText('或将 PDF 拖到窗口中'),
  ).toBeVisible();
  await page
    .frameLocator('#nativeShell > iframe')
    .locator('body')
    .evaluate((node) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['%PDF-1.7'], 'drag.pdf', { type: 'application/pdf' }));
      node.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer }));
    });
  await expect(page.frameLocator('#nativeShell > iframe').getByText('松开以打开')).toBeVisible();
  await expect(page.locator('#dropOverlay')).toBeHidden();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(
    page.frameLocator('#nativeShell > iframe').getByText('或将 PDF 拖到窗口中'),
  ).toBeVisible();
  await expect(page.locator('#readerToolbar')).toBeHidden();
  await expect(page.locator('.document-bar')).toHaveCount(0);
  await expect(page.locator('.app-header')).toBeHidden();
  await expect(
    page
      .frameLocator('#nativeShell > iframe')
      .getByRole('button', { name: '打开本地 PDF', exact: true }),
  ).toBeEnabled();
  await application!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setSize(1440, 900),
  );
  await page.screenshot({ path: testInfo.outputPath('welcome-1440.png') });
  await application!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setSize(800, 560),
  );
  await page.screenshot({ path: testInfo.outputPath('welcome-800.png') });
  await quitApplication();
  page = await launch();
  await expect(
    page
      .frameLocator('#nativeShell > iframe')
      .getByRole('button', { name: '打开本地 PDF', exact: true }),
  ).toBeEnabled();
  await expect(page.locator('.mac-titlebar-title')).toBeHidden();
  await expect(page.locator('#nativeShell')).toBeVisible();
  await application!.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, documentA);
  await page
    .frameLocator('#nativeShell > iframe')
    .getByRole('button', { name: '打开本地 PDF', exact: true })
    .click();
  await expect(page.locator('#pageNumber')).toBeEnabled();
  if (process.platform === 'darwin') {
    await expect(page.locator('.mac-titlebar-title')).toBeVisible();
    await expect(page.locator('.mac-titlebar-title')).toHaveText('a.pdf');
  }
  await closeDocument(page);
  await expect(page.locator('.mac-titlebar-title')).toBeHidden();
  await expect(page.frameLocator('#nativeShell > iframe').getByText('最近阅读')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('welcome-recent.png') });
  await page.frameLocator('#nativeShell > iframe').getByRole('button', { name: 'a.pdf' }).click();
  await expect(page.locator('#pageNumber')).toBeEnabled();
});

test('next application launch automatically restores the last document and reading position', async () => {
  let page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await jump(page, 6);
  await quitApplication();
  page = await launch();
  await expect(page).toHaveTitle('a.pdf');
  await expect(page.locator('#pageNumber')).toHaveValue('6');
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeHidden();
  await closeDocument(page);
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
  await expect(page.locator('#readerToolbar')).toBeHidden();
  // Closing a document does not immediately reopen it in the same window.
  expect(await page.evaluate(async () => (await window.panopdf!.getStartup()).file)).toBeNull();
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
});

test('an explicit startup file wins over the previous document', async () => {
  await seedRecent(documentA, 7);
  const page = await launch(documentB);
  await expect(page).toHaveTitle('b.pdf');
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect(page.locator('#pageNumber')).toHaveValue('1');
  const settings = JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8'));
  expect(
    settings.recents.find((entry: { path: string }) => entry.path === documentA).position.page,
  ).toBe(7);
});

test('missing last file is recoverable through the open shortcut and window controls work', async ({}, testInfo) => {
  await seedRecent(path.join(directory, 'missing.pdf'));
  const page = await launch();
  await expect(page.locator('#noticeText')).toContainText('文件已移动或删除');
  await expect(
    page
      .frameLocator('#nativeShell > iframe')
      .getByRole('button', { name: '打开本地 PDF', exact: true }),
  ).toBeEnabled();
  await application!.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, documentA);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+o' : 'Control+o');
  await expect(page).toHaveTitle('a.pdf');
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect(page.locator('#fileMenu')).toHaveCount(0);
  await expect(page.locator('#notice')).toHaveAttribute('role', 'alert');
  await expect(page.locator('#notice')).toHaveClass(/ui-base/);
  await page.locator('#dismissNotice').click();
  await expect(page.locator('#notice')).toBeHidden();
  await choose(page, 'zoomMode', 'pages-3');
  await page.screenshot({ path: testInfo.outputPath('native-titlebar-reader.png') });

  await expect(page.locator('#titlebar')).toBeVisible({ visible: process.platform === 'darwin' });
  expect(
    await page
      .locator('#outlineToggle')
      .evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region')),
  ).toBe('no-drag');
  // Small CI displays can start with a screen-sized window. Establish the normal state first.
  await application!.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.unmaximize();
    window.setSize(800, 560);
  });
  await expect
    .poll(() => page.evaluate(() => window.panopdf!.getWindowState()))
    .toMatchObject({ maximized: false });
  if (process.platform === 'darwin')
    await page.locator('#maximizeWindow').click({ modifiers: ['Alt'] });
  else
    await application!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.maximize(),
    );
  await expect
    .poll(() => page.evaluate(() => window.panopdf!.getWindowState()))
    .toMatchObject({ maximized: true });
  if (process.platform === 'darwin')
    await page.locator('#maximizeWindow').click({ modifiers: ['Alt'] });
  else
    await application!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.unmaximize(),
    );
  await expect
    .poll(() => page.evaluate(() => window.panopdf!.getWindowState()))
    .toMatchObject({ maximized: false });
  if (process.platform === 'darwin') await page.locator('#minimizeWindow').click();
  else
    await application!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.minimize(),
    );
  await expect
    .poll(() =>
      application!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized()),
    )
    .toBe(true);
  await application!.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.restore();
    window.focus();
  });
  await jump(page, 5);
  const closed = page.waitForEvent('close');
  if (process.platform === 'darwin') await page.locator('#closeWindow').click();
  else
    await application!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await closed;
  await expect
    .poll(
      async () =>
        JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8')).recents[0]
          .position.page,
    )
    .toBe(5);
});

test('a pending resize must not overwrite navigation before the next frame', async () => {
  const page = await launch(documentA);
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await application!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1024, 642),
  );
  await page.locator('#zoomPercent').fill('55%');
  await page.locator('#zoomPercent').press('Enter');
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const settledPage = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const container = document.getElementById('viewerContainer')!;
        const width = container.clientWidth;
        // This observer runs after the reader's observer has queued its resize frame.
        const observer = new ResizeObserver(() => {
          if (container.clientWidth === width) return;
          observer.disconnect();
          const input = document.getElementById('pageNumber') as HTMLInputElement;
          input.value = '7';
          input.dispatchEvent(new Event('change'));
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(input.value)));
        });
        observer.observe(container);
        container.style.right = '1px';
      }),
  );
  expect(settledPage).toBe('7');
  await closeDocument(page);
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
  expect(
    JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8')).recents[0].position
      .page,
  ).toBe(7);
  await page.frameLocator('#nativeShell > iframe').getByRole('button', { name: /a.pdf/ }).click();
  await expect(page.locator('#pageNumber')).toHaveValue('7');
});

async function pickDocument(page: Page, file: string) {
  await application!.evaluate(({ dialog }, filename) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
  }, file);
  await page
    .frameLocator('#nativeShell > iframe')
    .getByRole('button', { name: '打开本地 PDF', exact: true })
    .click();
}

async function closeDocument(page: Page) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
}

async function expectRendered(page: Page) {
  await expect(page.locator('#pageNumber')).toBeEnabled();
  await expect(page.locator('#viewer .page[data-loaded="true"] canvas').first()).toBeVisible();
}

test('opening keeps a measurable host and UI updates preserve viewer and PDF page identity', async () => {
  const page = await launch();
  await page.evaluate(() => {
    const host = document.getElementById('viewerContainer')!;
    const samples: { width: number; height: number; hidden: boolean; indeterminate: boolean }[] =
      [];
    const observer = new MutationObserver(() => {
      if (document.getElementById('readingArea')!.getAttribute('aria-busy') !== 'true') return;
      // Opening first closes the previous (possibly empty) reader. Only opening shows the toolbar.
      if (document.getElementById('readerToolbar')!.hidden) return;
      const rect = host.getBoundingClientRect();
      const progress = document.querySelector('#loadingState [role="progressbar"]');
      samples.push({
        width: rect.width,
        height: rect.height,
        hidden: host.hidden !== false,
        indeterminate:
          !!progress?.hasAttribute('data-indeterminate') && !progress.hasAttribute('aria-valuenow'),
      });
    });
    observer.observe(document.getElementById('readingArea')!, { attributes: true, subtree: true });
    (window as any).__openingEvidence = {
      observer,
      samples,
      host,
      viewer: document.getElementById('viewer'),
    };
  });
  await pickDocument(page, documentA);
  await expectRendered(page);
  const opening = await page.evaluate(() => {
    const evidence = (window as any).__openingEvidence;
    evidence.observer.disconnect();
    evidence.page = document.querySelector('#viewer .page');
    return evidence.samples as {
      width: number;
      height: number;
      hidden: boolean;
      indeterminate: boolean;
    }[];
  });
  expect(opening.length).toBeGreaterThan(0);
  expect(
    opening.every(
      (sample) => sample.width > 0 && sample.height > 0 && !sample.hidden && sample.indeterminate,
    ),
    JSON.stringify(opening),
  ).toBe(true);
  const stable = () =>
    page.evaluate(() => {
      const evidence = (window as any).__openingEvidence;
      return (
        evidence.host === document.getElementById('viewerContainer') &&
        evidence.viewer === document.getElementById('viewer') &&
        evidence.page === document.querySelector('#viewer .page') &&
        evidence.page.isConnected
      );
    });
  await clickToolbar(page, 'searchToggle');
  await page.locator('#searchQuery').fill('panorama');
  await expect(page.locator('#findCount')).toContainText('/ 12 处');
  expect(await stable()).toBe(true);
  await page.locator('#outlineTab').click();
  await page.getByRole('button', { name: 'Chapter four', exact: true }).click();
  await expect(page.locator('#pageNumber')).toHaveValue('4');
  expect(await stable()).toBe(true);
  await page.locator('#closePanel').click();
  await choose(page, 'scrollInput', 'smooth');
  await clickToolbar(page, 'scrollInput');
  await page.keyboard.press('Escape');
  expect(await stable()).toBe(true);
  // Layout/zoom may replace canvases, but PDF.js page and host nodes remain owned by the reader.
  await clickToolbar(page, 'zoomIn');
  await choose(page, 'layoutMode', 'vertical');
  expect(await stable()).toBe(true);
});

test('repeated close and reopen terminates every document worker', async () => {
  const page = await launch();
  const created: string[] = [];
  const closed: string[] = [];
  page.on('worker', (worker) => {
    created.push(worker.url());
    worker.on('close', () => closed.push(worker.url()));
  });
  await pickDocument(page, documentA);
  for (let cycle = 0; cycle < 4; cycle++) {
    await expectRendered(page);
    await expect.poll(() => page.workers().length).toBe(1);
    expect(page.workers()[0]!.url()).toMatch(/^pano:\/\/app\/assets\/pdf\.worker.*\.mjs$/);
    await closeDocument(page);
    await expect.poll(() => page.workers().length).toBe(0);
    await expect(page.locator('#viewer .page')).toHaveCount(0);
    await expect.poll(() => closed.length).toBe(cycle + 1);
    if (cycle < 3)
      await page
        .frameLocator('#nativeShell > iframe')
        .getByRole('button', { name: /a.pdf/ })
        .click();
  }
  expect(created).toHaveLength(4);
  expect(closed).toEqual(created);
});

test('focused page, zoom and column drafts survive reader state changes and Escape restores values', async () => {
  const page = await launch(documentA);
  await expectRendered(page);
  await page.locator('#pageNumber').fill('9');
  // dispatchEvent changes reader state without moving keyboard focus or committing the draft.
  await page.locator('#zoomIn').dispatchEvent('click');
  await expect(page.locator('#pageNumber')).toBeFocused();
  await expect(page.locator('#pageNumber')).toHaveValue('9');
  await page.locator('#pageNumber').press('Escape');
  await expect(page.locator('#pageNumber')).toHaveValue('1');
  const zoom = await page.locator('#zoomPercent').inputValue();
  await page.locator('#zoomPercent').fill('137%');
  await page.locator('#nextPage').dispatchEvent('click');
  await expect(page.locator('#pageNumber')).toHaveValue('2');
  await expect(page.locator('#zoomPercent')).toBeFocused();
  await expect(page.locator('#zoomPercent')).toHaveValue('137%');
  await page.locator('#zoomPercent').press('Escape');
  await expect(page.locator('#zoomPercent')).toHaveValue(zoom);
  await choose(page, 'layoutMode', 'vertical');
  await page.locator('#columns').fill('4');
  await page.locator('#zoomIn').dispatchEvent('click');
  await expect(page.locator('#columns')).toHaveValue('4');
  await page.locator('#columns').press('Escape');
  await expect(page.locator('#columns')).toHaveValue('1');
});

test('search composing Enter does not advance the current match', async () => {
  const page = await launch(documentA);
  await expectRendered(page);
  await clickToolbar(page, 'searchToggle');
  await page.locator('#searchQuery').fill('panorama');
  await expect(page.locator('#findCount')).toHaveText('1 / 12 处');
  await page.locator('#searchQuery').dispatchEvent('compositionstart');
  await page
    .locator('#searchQuery')
    .dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(page.locator('#searchQuery')).toBeFocused();
  await expect(page.locator('#findCount')).toHaveText('1 / 12 处');
  await page.locator('#searchQuery').dispatchEvent('compositionend', { data: 'panorama' });
  await page.locator('#searchQuery').press('Enter');
  await expect(page.locator('#findCount')).toHaveText('2 / 12 处');
});

test('@migration numeric composing Enter preserves focus and waits for an explicit commit', async () => {
  const page = await launch(documentA);
  await expectRendered(page);
  for (const [selector, draft] of [
    ['#pageNumber', '4'],
    ['#zoomPercent', '85%'],
  ] as const) {
    const status = await page.locator('#documentStatus').textContent();
    await page.locator(selector).fill(draft);
    await page.locator(selector).dispatchEvent('compositionstart');
    await page
      .locator(selector)
      .dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
    await expect(page.locator(selector)).toBeFocused();
    await expect(page.locator(selector)).toHaveValue(draft);
    await expect(page.locator('#documentStatus')).toHaveText(status!);
    await page.locator(selector).dispatchEvent('compositionend', { data: draft });
    await page.locator(selector).press('Enter');
    await expect(page.locator(selector)).toHaveValue(draft);
    await expect(page.locator('#viewerContainer')).toBeFocused();
  }
});

test('password incorrect, cancel and recovery release the worker and preserve opening geometry', async () => {
  const encrypted = path.join(directory, 'encrypted.pdf');
  await writeFile(encrypted, encryptedFixture());
  const page = await launch();
  await pickDocument(page, encrypted);
  await expect(page.locator('#passwordDialog')).toBeVisible();
  await expect(page.locator('#passwordInput')).toBeFocused();
  await expect(page.locator('#pageNumber')).toBeDisabled();
  const size = await page
    .locator('#viewerContainer')
    .evaluate((node) => ({ width: node.clientWidth, height: node.clientHeight }));
  expect(size.width).toBeGreaterThan(0);
  expect(size.height).toBeGreaterThan(0);
  await page.locator('#passwordInput').fill('incorrect-password');
  await page.locator('#submitPassword').click();
  await expect(page.locator('#passwordError')).toBeVisible();
  await expect(page.locator('#passwordInput')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#passwordInput')).toBeFocused();
  await page.locator('#cancelPassword').click();
  await expect(page.locator('#passwordDialog')).toBeHidden();
  await expect(page.locator('#nativeShell[data-phase="empty"][data-mounted="true"]')).toBeVisible();
  await expect(page.locator('#passwordInput')).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await page
    .frameLocator('#nativeShell > iframe')
    .getByRole('button', { name: /encrypted.pdf/ })
    .click();
  await expect(page.locator('#passwordDialog')).toBeVisible();
  await page.locator('#passwordInput').fill(fixturePassword);
  await page.locator('#submitPassword').click();
  await expectRendered(page);
  await expect(page.locator('#viewer .textLayer')).toContainText('encrypted local fixture');
  await expect(page.locator('#passwordDialog')).toBeHidden();
  await closeDocument(page);
  await expect.poll(() => page.workers().length).toBe(0);
  await pickDocument(page, documentA);
  await expectRendered(page);
  await expect(page.locator('#pageTotal')).toHaveText('/ 12');
});

test('local raster-only scanned PDF renders and returns no text search match', async () => {
  const scanned = path.join(directory, 'scanned.pdf');
  await writeFile(scanned, await scannedFixture());
  const page = await launch(scanned);
  await expectRendered(page);
  await expect(page.locator('#pageTotal')).toHaveText('/ 3');
  await expect(page.locator('#viewer .textLayer').first()).toHaveText('');
  // Canvas existence alone could be an empty image; check actual dark ink and light paper.
  const raster = await page
    .locator('#viewer .page canvas')
    .first()
    .evaluate((node) => {
      const canvas = node as HTMLCanvasElement;
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      let dark = 0;
      let light = 0;
      for (let index = 0; index < data.length; index += 4) {
        if (data[index]! < 100) dark++;
        if (data[index]! > 200) light++;
      }
      return { dark, light };
    });
  expect(raster.dark).toBeGreaterThan(1000);
  expect(raster.light).toBeGreaterThan(1000);
  await clickToolbar(page, 'searchToggle');
  await page.locator('#searchQuery').fill('panorama');
  await expect(page.locator('#findCount')).toHaveText('未找到匹配');
  await closeDocument(page);
  await expect.poll(() => page.workers().length).toBe(0);
});

test('CMap, font, WASM and image assets resolve locally while remote requests are denied', async () => {
  const page = await launch(documentA);
  await expectRendered(page);
  const assets = await page.evaluate(async () =>
    Promise.all(
      [
        'pdfjs/cmaps/Adobe-Japan1-UCS2.bcmap',
        'pdfjs/standard_fonts/FoxitSerif.pfb',
        'pdfjs/wasm/openjpeg.wasm',
        'pdfjs/images/annotation-comment.svg',
      ].map(async (relative) => {
        const response = await fetch(relative);
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
          url: response.url,
          status: response.status,
          bytes: bytes.length,
          magic: Array.from(bytes.subarray(0, 4)),
          type: response.headers.get('content-type'),
        };
      }),
    ),
  );
  for (const asset of assets) {
    expect(asset.url).toMatch(/^pano:\/\/app\/pdfjs\//);
    expect(asset.status).toBe(200);
    expect(asset.bytes).toBeGreaterThan(100);
  }
  expect(assets[2]!.magic).toEqual([0, 97, 115, 109]);
  expect(assets[2]!.type).toBe('application/wasm');
  expect(assets[3]!.type).toBe('image/svg+xml');
  expect(page.workers().map((worker) => worker.url())).toEqual([
    expect.stringMatching(/^pano:\/\/app\/assets\//),
  ]);

  // A reachable loopback endpoint proves denial, without contacting an external service.
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.end('reachable');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind');
  const url = `http://127.0.0.1:${address.port}/denied`;
  try {
    expect(await (await fetch(url)).text()).toBe('reachable');
    expect(requests).toBe(1);
    requests = 0;
    const denial = await page.evaluate(
      async (urls) => {
        const violations: string[] = [];
        const listener = (event: SecurityPolicyViolationEvent) => violations.push(event.blockedURI);
        document.addEventListener('securitypolicyviolation', listener);
        const blocked = await Promise.all(
          urls.map(async (url) => {
            try {
              await fetch(url);
              return false;
            } catch {
              return true;
            }
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        document.removeEventListener('securitypolicyviolation', listener);
        return { blocked, violations };
      },
      [url, 'https://example.invalid/panopdf-denied'],
    );
    expect(denial.blocked).toEqual([true, true]);
    expect(denial.violations).toEqual(
      expect.arrayContaining([url, 'https://example.invalid/panopdf-denied']),
    );
    // Also exercise Electron's session request filter independently of renderer CSP.
    const mainDenial = await application!.evaluate(async ({ BrowserWindow }, target) => {
      try {
        await BrowserWindow.getAllWindows()[0]!.webContents.session.fetch(target);
        return 'allowed';
      } catch (error) {
        return String(error);
      }
    }, url);
    expect(mainDenial).toContain('ERR_BLOCKED_BY_CLIENT');
    expect(requests).toBe(0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('browser preview repeatedly reopens the same local file without transferring the saved bytes', async ({}, testInfo) => {
  // An existing Chromium can be supplied; this test never downloads or installs a browser.
  const executablePath = process.env.PANO_PREVIEW_CHROMIUM ?? chromium.executablePath();
  test.skip(
    !existsSync(executablePath),
    'Chromium is not installed; set PANO_PREVIEW_CHROMIUM to an existing executable',
  );
  const root = path.resolve('dist');
  const mime: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
  };
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
      const filename = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!filename.startsWith(`${root}${path.sep}`)) {
        response.writeHead(403).end();
        return;
      }
      const bytes = await readFile(filename);
      response.writeHead(200, {
        'Content-Type': mime[path.extname(filename)] ?? 'application/octet-stream',
      });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const consoleErrors: string[] = [];
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Preview server did not bind');
    browser = await chromium.launch({ executablePath });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    await page.goto(`http://127.0.0.1:${address.port}/`);
    expect(await page.evaluate(() => typeof window.panopdf)).toBe('undefined');
    await expect(
      page
        .frameLocator('#nativeShell > iframe')
        .getByRole('button', { name: '打开本地 PDF', exact: true }),
    ).toBeEnabled();
    await page.locator('#browserFile').setInputFiles(documentA);
    for (let cycle = 0; cycle < 3; cycle++) {
      await expectRendered(page);
      await expect(page.locator('#pageTotal')).toHaveText('/ 12');
      await expect.poll(() => page.workers().length).toBe(1);
      await jump(page, cycle + 2);
      await closeDocument(page);
      await expect.poll(() => page.workers().length).toBe(0);
      if (cycle < 2) {
        await page
          .frameLocator('#nativeShell > iframe')
          .getByRole('button', { name: /a.pdf/ })
          .click();
        await expect(page.locator('#pageNumber')).toHaveValue(String(cycle + 2));
      }
    }
    expect(errors).toEqual([]);
  } finally {
    await testInfo.attach('preview-environment', {
      body: JSON.stringify({ version: browser?.version(), consoleErrors }, null, 2),
      contentType: 'application/json',
    });
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
