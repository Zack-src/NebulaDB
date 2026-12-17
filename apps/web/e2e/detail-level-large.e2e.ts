import { test } from "node:test";
import { login, startE2eEnvironment } from "./harness.js";

/**
 * A schema of more than 150 tables opens compact to stay quick, but the detail
 * level someone picks is the one they get, including after a reload.
 */

const PORT = Number(process.env.E2E_PORT) || 4461;

test("detail level: a big schema opens compact and shows its columns once asked to", { timeout: 180_000 }, async () => {
  const env = await startE2eEnvironment(PORT);
  try {
    const page = await env.browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(60_000);
    await login(page, env.baseUrl);

    const projectId = await page.evaluate(async () => {
      const json = { "content-type": "application/json" };
      const { id } = (await (await fetch("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name: "Grand" }) })).json()) as { id: string };
      const source = Array.from({ length: 160 }, (_, i) => `Table t${i} {\n  id int [pk]\n  libelle_${i} varchar\n}`).join("\n");
      const res = await fetch(`/api/projects/${id}/import`, { method: "POST", headers: json, body: JSON.stringify({ source }) });
      if (!res.ok) throw new Error(await res.text());
      return id;
    });

    await page.goto(`${env.baseUrl}/project/${projectId}`);
    const trigger = (label: string) => page.getByRole("button", { name: label, exact: true });
    const columns = page.locator(".svelte-flow__node").getByText(/^libelle_\d+$/);

    // The toolbar says what is drawn.
    await trigger("Compact").waitFor();
    // The guided tour of a first visit would cover the page.
    await page.keyboard.press("Escape");
    await columns.first().waitFor({ state: "detached" });

    await trigger("Compact").click();
    await page.getByText("Complet", { exact: true }).click();
    await trigger("Complet").waitFor();
    await columns.first().waitFor({ state: "attached" });

    await page.reload();
    await trigger("Complet").waitFor();
    await columns.first().waitFor({ state: "attached" });

    await trigger("Complet").click();
    await page.getByText("Compact", { exact: true }).last().click();
    await trigger("Compact").waitFor();
    await columns.first().waitFor({ state: "detached" });
  } finally {
    await env.teardown();
  }
});
