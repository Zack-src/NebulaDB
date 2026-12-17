import assert from "node:assert/strict";
import { test } from "node:test";
import { login, startE2eEnvironment } from "./harness.js";

/** Hovering a column whose type is an enum lists the values it can take, to the right of the table. */

const PORT = Number(process.env.E2E_PORT) || 4463;

test("hovering an enum column lists the enum's values beside the table", { timeout: 60_000 }, async () => {
  const env = await startE2eEnvironment(PORT);
  try {
    const page = await env.browser.newPage({ viewport: { width: 1400, height: 800 } });
    await login(page, env.baseUrl);
    const projectId = await page.evaluate(async () => {
      const json = { "content-type": "application/json" };
      const { id } = (await (await fetch("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name: "Logs" }) })).json()) as { id: string };
      const source = "Enum Log_type_enum {\n  AUTH\n  SITE\n  SOFTWARE\n  ADMIN\n}\nTable Log {\n  id int [pk]\n  type Log_type_enum [pk]\n  message text [pk]\n}\n";
      const res = await fetch(`/api/projects/${id}/import`, { method: "POST", headers: json, body: JSON.stringify({ source }) });
      if (!res.ok) throw new Error(await res.text());
      return id;
    });
    await page.goto(`${env.baseUrl}/project/${projectId}`);
    const table = page.locator(".svelte-flow__node-table");
    await table.waitFor({ timeout: 15_000 });
    await page.keyboard.press("Escape");

    const row = table.locator(".table-node-row", { hasText: "Log_type_enum" });
    await row.locator(".table-row-name").hover();
    const list = page.getByTestId("tooltip-enum");
    await list.waitFor({ timeout: 5_000 });
    assert.deepEqual(await list.locator("li").allInnerTexts(), ["AUTH", "SITE", "SOFTWARE", "ADMIN"]);
    const rowBox = (await row.boundingBox())!;
    const listBox = (await list.boundingBox())!;
    assert.ok(listBox.x >= rowBox.x + rowBox.width, "the list is to the right of the column");
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/enum-hover.png` });

    // A column of an ordinary type keeps its ordinary tooltip.
    await page.mouse.move(5, 5);
    await list.waitFor({ state: "detached" });
    await table.locator(".table-node-row", { hasText: "message" }).locator(".table-row-name").hover();
    await page.getByText("message (text)", { exact: true }).waitFor({ timeout: 5_000 });
    assert.equal(await list.count(), 0);
  } finally {
    await env.teardown();
  }
});
