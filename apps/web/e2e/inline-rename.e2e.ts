import assert from "node:assert/strict";
import { test } from "node:test";
import type { Locator, Page } from "playwright-core";
import { login, startE2eEnvironment } from "./harness.js";

/**
 * Renaming a table, a column, an enum or an enum value happens in place, with the same field: opening the field changes neither the size of the
 * table nor the size of the text, and the whole name stays visible.
 */

const PORT = Number(process.env.E2E_PORT) || 4437;

async function openNewProject(page: Page): Promise<void> {
  const inputCountBefore = await page.locator("input").count();
  await page.getByRole("button", { name: "Nouveau projet" }).first().click();
  await page.locator("input").nth(inputCountBefore).waitFor({ timeout: 10_000 });
  await page.locator("input").last().press("Escape");
  const card = page.getByText("Nouveau schéma 1", { exact: true });
  await card.waitFor({ timeout: 10_000 });
  await card.click();
  await page.locator(".svelte-flow__pane").waitFor({ timeout: 10_000 });
}

const textStyle = (el: Locator) =>
  el.evaluate((node) => {
    const style = getComputedStyle(node);
    return { fontSize: style.fontSize, fontWeight: style.fontWeight };
  });

test(
  "renaming a table or a column in place keeps the table and the text the same size",
  { timeout: 60_000 },
  async () => {
    const env = await startE2eEnvironment(PORT);
    try {
      const page = await env.browser.newPage({ viewport: { width: 1400, height: 800 } });
      await login(page, env.baseUrl);
      await openNewProject(page);
      await page.locator(".svelte-flow__pane").click({ button: "right", position: { x: 300, y: 200 } });
      await page.getByText("Ajouter une table", { exact: true }).click();
      const node = page.locator(".svelte-flow__node").first();
      await node.waitFor({ timeout: 10_000 });

      const cases = [
        { what: "table", name: node.locator("span").first(), target: node.locator("span").first().locator("xpath=..") },
        {
          what: "column",
          name: node.locator(".table-row-name", { hasText: /^id$/ }),
          target: node.locator(".table-row-name", { hasText: /^id$/ }),
        },
      ];
      for (const { what, name, target } of cases) {
        const textBefore = await textStyle(name);
        const sizeBefore = await node.boundingBox();
        await target.dispatchEvent("dblclick");
        const input = node.locator("input");
        await input.waitFor({ timeout: 5_000 });
        assert.deepEqual(await textStyle(input), textBefore, `${what}: same text size while editing`);
        assert.deepEqual(await node.boundingBox(), sizeBefore, `${what}: the table keeps its size`);
        assert.ok(
          await input.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth + 1),
          `${what}: the whole name is visible`,
        );
        if (process.env.E2E_SHOTS)
          await page.screenshot({ path: `${process.env.E2E_SHOTS}/inline-rename-${what}.png` });
        await input.press("Escape");
        await input.waitFor({ state: "detached", timeout: 5_000 });
      }
    } finally {
      await env.teardown();
    }
  },
);

test("an enum is drawn with the same parts as a table, and renamed with the same field", { timeout: 60_000 }, async () => {
  const env = await startE2eEnvironment(PORT);
  try {
    const page = await env.browser.newPage({ viewport: { width: 1400, height: 800 } });
    await login(page, env.baseUrl);
    const projectId = await page.evaluate(async () => {
      const json = { "content-type": "application/json" };
      const { id } = (await (await fetch("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name: "Enums" }) })).json()) as { id: string };
      const res = await fetch(`/api/projects/${id}/import`, { method: "POST", headers: json, body: JSON.stringify({ source: "Enum status {\n  open\n  closed\n}\nTable users {\n  id int [pk]\n  state status\n}\n" }) });
      if (!res.ok) throw new Error(await res.text());
      return id;
    });
    await page.goto(`${env.baseUrl}/project/${projectId}`);
    const node = page.locator(".svelte-flow__node-enum");
    await node.waitFor({ timeout: 15_000 });
    await page.keyboard.press("Escape");

    const table = page.locator(".svelte-flow__node-table");
    await table.waitFor({ timeout: 10_000 });
    const look = (el: Locator) =>
      el.evaluate((box) => {
        // No named helper in here: the function is serialised into the page.
        const header = box.firstElementChild!;
        const styles = [header, header.nextElementSibling!].map((part) => {
          const s = getComputedStyle(part);
          return [s.height, s.paddingLeft, s.fontSize, s.fontWeight, s.borderTopWidth].join(" ");
        });
        return { radius: getComputedStyle(box).borderRadius, header: styles[0], row: styles[1] };
      });
    assert.deepEqual(await look(node.locator(":scope > div")), await look(table.locator(".table-node")));
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/enum-and-table.png` });

    for (const [what, text] of [["enum", "status"], ["enum value", "open"]]) {
      const name = node.getByText(text, { exact: true });
      const textBefore = await textStyle(name);
      await name.dispatchEvent("dblclick");
      const input = node.locator(".inline-name-input");
      await input.waitFor({ timeout: 5_000 });
      assert.equal(await node.locator("input").count(), 1, `${what}: no other kind of field`);
      assert.deepEqual(await textStyle(input), textBefore, `${what}: same text size while editing`);
      assert.equal(await input.evaluate((el) => getComputedStyle(el).borderTopWidth), "0px", `${what}: no box`);
      if (process.env.E2E_SHOTS)
        await page.screenshot({ path: `${process.env.E2E_SHOTS}/inline-rename-${what}.png` });
      await input.fill(`${text}_2`);
      await input.press("Enter");
      await node.getByText(`${text}_2`, { exact: true }).waitFor({ timeout: 5_000 });
    }
  } finally {
    await env.teardown();
  }
});
