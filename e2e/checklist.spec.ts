// Journey 7 (§13): ticked items stay where they are; ··· has Uncheck all.
import { desktopOnly, expect, K, openFromNotes, panel, itemBox, test, toast } from './journeys';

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
