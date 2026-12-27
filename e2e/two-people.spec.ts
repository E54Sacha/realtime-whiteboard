import { expect, test, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";

/** Two people on the same new board: Ana on a computer, Bo on a phone. Each has their own browser session. */
async function anaAndBo(browser: Browser): Promise<{ ana: Page; bo: Page }> {
  const open = async (options: BrowserContextOptions) => (await browser.newContext(options)).newPage();
  const ana = await open({ viewport: { width: 1280, height: 800 } });
  const bo = await open({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });

  await ana.goto("/");
  await ana.getByRole("button", { name: "Create a board" }).click();
  await ana.waitForURL(/\/r\/[\w-]{22}$/);
  await join(ana, "Ana");
  await bo.goto(ana.url());
  await join(bo, "Bo");
  await expect(ana.locator(".people li")).toHaveCount(2);
  return { ana, bo };
}

async function join(page: Page, name: string) {
  await page.locator("#name").fill(name);
  await page.getByRole("button", { name: "Join the board" }).click();
  await expect(page.locator(".board")).toBeVisible();
}

/** A place on the board, the same for everyone: from 0 to 1 in each direction. */
async function place(page: Page, x: number, y: number): Promise<[number, number]> {
  const box = (await page.locator(".board").boundingBox())!;
  return [box.x + x * box.width, box.y + y * box.height];
}

async function line(page: Page, y: number, { release = true } = {}) {
  await page.mouse.move(...(await place(page, 0.2, y)));
  await page.mouse.down();
  await page.mouse.move(...(await place(page, 0.8, y)), { steps: 12 });
  if (release) await page.mouse.up();
}

/** Is there ink in the middle of the board, at this height? */
const ink = (page: Page, y: number) =>
  page.locator(".board").evaluate(
    (board, y) =>
      [...board.querySelectorAll("canvas")].some((canvas) => {
        const [x, top] = [Math.round(canvas.width / 2), Math.round(canvas.height * y) - 3];
        return canvas.getContext("2d")!.getImageData(x, top, 1, 7).data.some((value, i) => i % 4 === 3 && value > 0);
      }),
    y,
  );
const expectInk = (page: Page, y: number, there = true) => expect.poll(() => ink(page, y)).toBe(there);

const note = (page: Page, text: string) => page.locator(`.note[aria-label="Note: ${text}"]`);

test("a line appears on the other screen while it's being drawn, and undo removes only mine", async ({ browser }) => {
  const { ana, bo } = await anaAndBo(browser);
  await line(ana, 0.3, { release: false });
  await expectInk(bo, 0.3);
  await ana.mouse.up();
  await line(bo, 0.6); // now the last line on the board is Bo's
  await expectInk(ana, 0.6);

  await ana.getByRole("button", { name: "Undo my last action" }).click();
  await expectInk(bo, 0.3, false);
  await expectInk(ana, 0.3, false);
  expect(await ink(ana, 0.6)).toBe(true);
});

test("one writes on a note while the other moves it: nothing is lost", async ({ browser }) => {
  const { ana, bo } = await anaAndBo(browser);
  await ana.getByRole("button", { name: "Sticky note" }).click();
  await ana.mouse.click(...(await place(ana, 0.2, 0.3)));
  await ana.keyboard.type("Cake");
  await expect(note(bo, "Cake")).toBeVisible();

  const box = (await note(bo, "Cake").boundingBox())!;
  const writing = ana.keyboard.type(" and candles", { delay: 60 });
  await bo.mouse.move(box.x + 10, box.y + 10);
  await bo.mouse.down();
  await bo.mouse.move(...(await place(bo, 0.7, 0.7)), { steps: 15 });
  await bo.mouse.up();
  await writing;

  const where = (page: Page) => note(page, "Cake and candles").evaluate((n) => [n.style.left, n.style.top].map(parseFloat));
  for (const page of [ana, bo]) await expect.poll(async () => (await where(page))[0]).toBeGreaterThan(40);
  expect(await where(ana)).toEqual(await where(bo));
});

test("after 30 seconds without a connection, both boards are the same again", async ({ browser }) => {
  const { ana, bo } = await anaAndBo(browser);
  await bo.context().setOffline(true);
  await expect(bo.locator(".status")).not.toBeEmpty();
  await line(ana, 0.3); // Bo misses this one…
  await line(bo, 0.6); // …and draws this one alone.
  await bo.waitForTimeout(30_000);
  expect(await ink(bo, 0.3)).toBe(false);
  expect(await ink(ana, 0.6)).toBe(false);

  await bo.context().setOffline(false);
  await expect(bo.locator(".status")).toBeEmpty({ timeout: 15_000 });
  await expectInk(bo, 0.3);
  await expectInk(ana, 0.6);
});

test("every button fits on the screen: small phone, phone, half a laptop, laptop", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create a board" }).click();
  await join(page, "Ana");
  for (const [width, height] of [[320, 568], [390, 760], [640, 360], [640, 560], [683, 605], [810, 700], [1366, 650]] as const) {
    await page.setViewportSize({ width, height });
    const cut = await page.locator(".room button").evaluateAll((buttons) =>
      buttons
        .filter((b) => b.getBoundingClientRect().left < 0 || b.getBoundingClientRect().right > innerWidth)
        .map((b) => b.getAttribute("aria-label") ?? b.textContent),
    );
    expect(cut, `${width} × ${height}`).toEqual([]);
  }
});

test("someone alone can open the same board twice, side by side", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "side by side" }).click();
  for (const name of ["Left", "Right"]) {
    await expect(page.frameLocator(`iframe[title="The board as ${name}"]`).locator(".people li")).toHaveCount(2);
  }
});
