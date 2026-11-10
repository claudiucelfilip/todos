// Journey 7 (§13): ticked items stay where they are; ··· has Uncheck all.
import { expect, K, openFromNotes, panel, itemBox, test } from './journeys';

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
