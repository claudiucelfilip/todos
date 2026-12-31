// Journey 7 (§13): ticked items stay where they are; ··· has Uncheck all.
import { desktopOnly, expect, K, openFromNotes, panel, itemBox, setTheme, test, toast } from './journeys';

test('7. ticked items stay in place; Uncheck all clears the ticks', async ({ app, api }) => {
  await openFromNotes(app, 'n0'); // Saturday shop: Lemons, Parmesan, Oat milk, Dish soap
  const rows = panel(app).locator('.dt-rows [data-testid^="item-"]:not([data-testid$="-handle"])');
  const texts = async () => (await rows.allInnerTexts()).map((t) => t.replace(/[\s⋮]+/g, ' ').trim());
  const before = await texts();
  expect(before).toHaveLength(4);
  await itemBox(app, K('n0-1')).click();
  await expect(panel(app).getByTestId(`item-${K('n0-1')}`)).toHaveClass(/checked/);
  expect(await texts()).toEqual(before); // same order
  // Struck through over the words only: a visible line-through, and no drawn line wider than the text.
  await expect.poll(() => rows.nth(1).evaluate((n) => {
    const t = n.querySelector('.dt-row-text')!;
    const s = getComputedStyle(t);
    const a = getComputedStyle(t, '::after');
    const range = document.createRange();
    range.selectNodeContents(t);
    const textWidth = range.getBoundingClientRect().width;
    const drawn = a.content !== 'none' && a.content !== 'normal' ? parseFloat(a.width) : 0;
    return { through: s.textDecorationLine.includes('line-through') && s.textDecorationColor !== 'rgba(0, 0, 0, 0)', tooWide: drawn > textWidth + 1 };
  })).toEqual({ through: true, tooWide: false });
  await expect.poll(async () => (await api.cards()).find((c) => c.id === K('n0')).items.map((i: any) => i.done)).toEqual([false, true, false, false]);

  await panel(app).getByRole('button', { name: 'Checklist actions' }).click();
  await app.getByRole('menuitem', { name: 'Uncheck all' }).click();
  await expect.poll(async () => (await api.cards()).find((c) => c.id === K('n0')).items.every((i: any) => !i.done)).toBe(true);
  await expect(panel(app).locator('.dt-row.checked')).toHaveCount(0);
});

test('leaving the add field adds what was typed; Esc keeps the draft', async ({ app, api }) => {
  await openFromNotes(app, 'n0');
  const add = panel(app).getByTestId('detail-add-items');
  const items = async () => (await api.cards()).find((c) => c.id === K('n0')).items.map((i: any) => i.text);
  await add.click();
  await add.pressSequentially('Olive oil');
  await panel(app).getByTestId('detail-title').click();
  await expect(add).toHaveValue('');
  await expect.poll(items).toContain('Olive oil');
  await expect(panel(app).locator('.dt-row-text', { hasText: 'Olive oil' })).toHaveCount(1);

  await add.click();
  await add.pressSequentially('Not yet');
  await app.keyboard.press('Escape');
  await expect(add).not.toBeFocused();
  await expect(add).toHaveValue('Not yet');
  expect(await items()).not.toContain('Not yet');

  // An open [[ list is a link in progress, not an item.
  await add.fill('[[');
  await expect(app.locator('.link-pop')).toBeVisible();
  await panel(app).getByTestId('detail-title').click();
  await expect(add).toHaveValue('[[');
  expect((await items()).filter((t: string) => t.includes('[['))).toHaveLength(0);
});

test('the add field lines up with the rows: the plus fills the circle\'s slot', async ({ app }) => {
  await openFromNotes(app, 'n0');
  const g = await panel(app).evaluate((root) => {
    const box = (sel: string) => root.querySelector(sel)!.getBoundingClientRect();
    const input = root.querySelector('.dt-add-input')!;
    return {
      plus: [box('.dt-add-icon').left, box('.dt-add-icon').width],
      circle: [box('.dt-box').left, box('.dt-box').width],
      rowText: box('.dt-row-text').left,
      inputText: input.getBoundingClientRect().left + parseFloat(getComputedStyle(input).paddingLeft),
    };
  });
  expect(g.plus).toEqual(g.circle);
  expect(g.inputText).toBe(g.rowText);
});

// Opens a row's editor: a mouse click on desktop; touch layouts select the row first.
async function editRow(app: import('@playwright/test').Page, itemId: string) {
  const row = panel(app).getByTestId(`item-${itemId}`);
  const editor = row.locator('.dt-row-edit');
  await row.locator('.dt-row-text').click();
  if (!(await editor.count())) await row.locator('.dt-row-text').click();
  await expect(editor).toBeFocused();
  return editor;
}

test('Backspace in an emptied item removes it and puts the caret at the end of the item above', async ({ app, api }) => {
  await openFromNotes(app, 'n0'); // Lemons, Parmesan, Oat milk, Dish soap
  const texts = async () => (await api.cards()).find((c) => c.id === K('n0')).items.map((i: any) => i.text);
  const editor = await editRow(app, K('n0-1'));
  // Holding the key to clear the text (auto-repeat) never removes the item.
  await editor.fill('x');
  await app.keyboard.down('Backspace');
  await app.keyboard.down('Backspace');
  await app.keyboard.down('Backspace');
  await app.keyboard.up('Backspace');
  await expect(editor).toHaveValue('');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAttribute('placeholder', 'Press ⌫ again to remove');
  if (process.env.SHOT_DIR) await panel(app).screenshot({ path: `${process.env.SHOT_DIR}/empty-item-${test.info().project.name}.png` });
  expect(await texts()).toHaveLength(4);

  await editor.press('Backspace'); // a fresh press on the empty item
  await expect.poll(texts).toEqual(['Lemons', 'Oat milk', 'Dish soap']);
  const above = panel(app).getByTestId(`item-${K('n0-0')}`).locator('.dt-row-edit');
  await expect(above).toBeFocused();
  await expect(above).toHaveValue('Lemons');
  expect(await above.evaluate((t: HTMLTextAreaElement) => [t.selectionStart, t.selectionEnd])).toEqual([6, 6]);
  await expect(toast(app)).toContainText("Removed 'Parmesan'");

  await toast(app).getByRole('button', { name: 'Undo' }).click();
  await expect.poll(texts).toEqual(['Lemons', 'Parmesan', 'Oat milk', 'Dish soap']);
});

test('removing the emptied first item moves the caret to the start of the next one', async ({ app, api }) => {
  await openFromNotes(app, 'n0');
  const editor = await editRow(app, K('n0-0'));
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await editor.press('Backspace');
  await expect.poll(async () => (await api.cards()).find((c) => c.id === K('n0')).items.length).toBe(3);
  const next = panel(app).getByTestId(`item-${K('n0-1')}`).locator('.dt-row-edit');
  await expect(next).toBeFocused();
  expect(await next.evaluate((t: HTMLTextAreaElement) => [t.selectionStart, t.selectionEnd])).toEqual([0, 0]);
  await next.press('Backspace'); // at the start of a non-empty item: nothing happens
  await expect(next).toHaveValue('Parmesan');
});

test('the drag grip is centred on the row, level with the circle', async ({ app }) => {
  desktopOnly();
  await openFromNotes(app, 'n0');
  const row = panel(app).getByTestId(`item-${K('n0-0')}`);
  await row.hover();
  await expect(row.locator('.dt-row-handle')).toHaveCSS('opacity', '1');
  const mid = (sel: string) => row.locator(sel).evaluate((n) => {
    const b = n.getBoundingClientRect();
    return Math.round(b.top + b.height / 2);
  });
  expect(await mid('.dt-row-handle')).toBe(await mid('.dt-box'));
  if (process.env.SHOT_DIR) await row.screenshot({ path: `${process.env.SHOT_DIR}/grip.png`, scale: 'css' });
});

test('Enter inside an item splits it and opens the second half with the caret at its start', async ({ app, api }) => {
  await openFromNotes(app, 'n0');
  const editor = await editRow(app, K('n0-3')); // Dish soap
  await editor.evaluate((t: HTMLTextAreaElement) => t.setSelectionRange(4, 4));
  await editor.press('Enter');
  await expect.poll(async () => (await api.cards()).find((c) => c.id === K('n0')).items.map((i: any) => i.text)).toEqual(['Lemons', 'Parmesan', 'Oat milk', 'Dish', 'soap']);
  const half = panel(app).locator('.dt-row-edit');
  await expect(half).toBeFocused();
  await expect(half).toHaveValue('soap');
  expect(await half.evaluate((t: HTMLTextAreaElement) => [t.selectionStart, t.selectionEnd])).toEqual([0, 0]);
});

test('the [[ list hint fits its row', async ({ app }) => {
  await openFromNotes(app, 'n0');
  const add = panel(app).getByTestId('detail-add-items');
  await add.click();
  await add.pressSequentially('[[');
  const hint = app.locator('.link-pop-hint');
  await expect(hint).toBeVisible();
  expect(await hint.evaluate((n) => n.scrollWidth <= n.clientWidth && n.scrollHeight <= n.clientHeight)).toBe(true);
  if (process.env.SHOT_DIR) await app.locator('.link-pop').screenshot({ path: `${process.env.SHOT_DIR}/hint-${test.info().project.name}.png` });
});

for (const theme of ['light', 'dark', 'sky'] as const) {
  test(`selected text stays readable on its highlight (${theme})`, async ({ app }) => {
    await setTheme(app, theme);
    await openFromNotes(app, 'n0');
    const contrast = (sel: string) => app.locator(sel).first().evaluate((n) => {
      const s = getComputedStyle(n, '::selection');
      const probe = document.createElement('canvas').getContext('2d')!;
      const rgb = (c: string) => {
        probe.fillStyle = '#000';
        probe.fillStyle = c;
        probe.fillRect(0, 0, 1, 1);
        return [...probe.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const lum = (c: number[]) => {
        const [r, g, b] = c.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const [hi, lo] = [lum(rgb(s.color)), lum(rgb(s.backgroundColor))].sort((a, b) => b - a);
      return (hi + 0.05) / (lo + 0.05);
    });
    // The phone keeps its search field closed.
    for (const sel of ['.topbar-search input', '[data-testid="detail-title"]', '[data-testid="detail-add-items"]', '.dt-row-text'])
      if (await app.locator(sel).count()) expect(await contrast(sel), sel).toBeGreaterThan(4.5);
  });
}

test('checklist selection applies actions and removes row action icons', async ({ app, api }) => {
  await openFromNotes(app, 'n0'); // Lemons, Parmesan, Oat milk, Dish soap
  await expect(panel(app).locator('.dt-row-actions')).toHaveCount(0);

  await panel(app).getByRole('button', { name: 'Select' }).click();
  const dialog = app.getByRole('dialog', { name: 'Select' });
  await dialog.getByLabel('Lemons').check();
  await dialog.getByLabel('Oat milk').check();
  await dialog.getByRole('button', { name: 'Done' }).click();

  await expect(panel(app).getByRole('button', { name: '2 selected' })).toBeVisible();
  await panel(app).getByRole('button', { name: 'Checklist actions' }).click();
  await app.getByRole('menuitem', { name: 'Convert 2 to to dos' }).click();

  await expect.poll(async () => {
    const items = (await api.cards()).find((c) => c.id === K('n0')).items;
    return items.filter((i: any) => i.ref).map((i: any) => i.text);
  }).toEqual(['Lemons', 'Oat milk']);

  // Single selection can edit, and multi-selection can delete.
  await panel(app).getByRole('button', { name: 'Select' }).click();
  await app.getByRole('dialog', { name: 'Select' }).getByLabel('Parmesan').check();
  await app.getByRole('dialog', { name: 'Select' }).getByRole('button', { name: 'Done' }).click();
  await panel(app).getByRole('button', { name: 'Checklist actions' }).click();
  await app.getByRole('menuitem', { name: 'Edit' }).click();
  await expect(panel(app).getByRole('textbox', { name: 'Edit item' })).toBeFocused();
  await app.keyboard.press('Escape');

  await panel(app).getByRole('button', { name: 'Select' }).click();
  await app.getByRole('dialog', { name: 'Select' }).getByLabel('Parmesan').check();
  await app.getByRole('dialog', { name: 'Select' }).getByLabel('Dish soap').check();
  await app.getByRole('dialog', { name: 'Select' }).getByRole('button', { name: 'Done' }).click();
  await panel(app).getByRole('button', { name: 'Checklist actions' }).click();
  await app.getByRole('menuitem', { name: 'Delete 2 items' }).click();
  await expect.poll(async () => (await api.cards()).find((c) => c.id === K('n0')).items.length).toBe(2);
});
