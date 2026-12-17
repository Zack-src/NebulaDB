import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { login, startE2eEnvironment } from "./harness.js";

/**
 * The schema's initial data at a glance (how many tables have some, which ones),
 * taking the rows of several tables from the database at once, and the question
 * asked before a project goes to the trash.
 *
 * Set `E2E_SHOTS=<dir>` to keep a screenshot of each step.
 */

const PORT = Number(process.env.E2E_PORT) || 4437;

test("seeds: several tables take their rows from the database at once", { timeout: 90_000 }, async () => {
  const targetFile = join(mkdtempSync(join(tmpdir(), "nebuladb-e2e-seed-overview-")), "shop.sqlite");
  const env = await startE2eEnvironment(PORT);
  try {
    const page = await env.browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(15_000);
    let shot = 0;
    const snap = async (name: string) => {
      if (process.env.E2E_SHOTS)
        await page.screenshot({ path: join(process.env.E2E_SHOTS, `seed-overview-${++shot}-${name}.png`) });
    };
    await login(page, env.baseUrl);

    const projectId = await page.evaluate(
      async ({ filePath }) => {
        const json = { "content-type": "application/json" };
        const { id } = (await (await fetch("/api/projects", { method: "POST", headers: json, body: JSON.stringify({ name: "Boutique" }) })).json()) as { id: string };
        await fetch(`/api/projects/${id}/import`, { method: "POST", headers: json, body: JSON.stringify({
          source: "Table countries {\n  code varchar(3) [pk]\n}\nTable currencies {\n  code varchar(3) [pk]\n}\nTable orders {\n  code varchar(3) [pk]\n}\n",
        }) });
        const connection = await fetch(`/api/projects/${id}/connections`, { method: "POST", headers: json, body: JSON.stringify({ name: "Base boutique", engine: "sqlite", filePath }) });
        const connId = ((await connection.json()) as { connection: { id: string } }).connection.id;
        await fetch(`/api/projects/${id}/connections/${connId}/apply-deployment`, { method: "POST", headers: json, body: JSON.stringify({ resolutions: {} }) });
        return id;
      },
      { filePath: targetFile },
    );
    const target = new Database(targetFile);
    target.exec("INSERT INTO countries VALUES ('FR'), ('BE'); INSERT INTO currencies VALUES ('EUR')");
    target.close();

    await page.goto(`${env.baseUrl}/project/${projectId}`);
    const summary = page.getByTestId("seed-summary");
    await summary.getByText("0 avec données par défaut").waitFor();
    // The guided tour of a first visit would cover the page.
    await page.keyboard.press("Escape");
    await summary.click();
    const dialog = page.getByRole("dialog", { name: "Données par défaut" });
    await dialog.getByText("3 tables, dont 0 avec des données par défaut").waitFor();
    await dialog.getByText("Tout sélectionner").click();
    // The first read is refused by a rate limit: it is waited out and sent again, not reported as a failure.
    let refused = false;
    await page.route("**/from-database", (route) => {
      if (refused) return route.continue();
      refused = true;
      return route.fulfill({ status: 429, json: { code: "CONNECTION_RATE_LIMITED", error: "slow down", retryAfterSeconds: 2 } });
    });
    await dialog.getByRole("button", { name: "Reprendre les lignes de la base (3 tables)" }).click();
    await dialog.getByText(/reprise automatique dans \d s/).waitFor();
    await dialog.getByText("2 lignes enregistrées").waitFor();
    await dialog.getByText("1 ligne enregistrée").waitFor();
    await dialog.getByText("Table vide dans la base, rien enregistré").waitFor();
    await dialog.getByText("3 tables, dont 2 avec des données par défaut").waitFor();
    await snap("dialog");
    await dialog.getByRole("button", { name: "Fermer" }).last().click();

    await page.getByTestId("table-seed-badge").nth(1).waitFor();
    assert.equal(await page.getByTestId("table-seed-badge").count(), 2);
    await snap("canvas");

    // Removing the initial data of several tables at once, behind an inline confirmation.
    await summary.click();
    // The search narrows the list, and "select all" with it.
    const search = dialog.getByRole("searchbox", { name: "Rechercher une table…" });
    await search.fill("zzz");
    await dialog.getByText("Aucune table ne correspond").waitFor();
    await search.fill("COUNTR");
    await dialog.getByText("Tout sélectionner").click();
    await dialog.getByRole("button", { name: "Supprimer les données par défaut (1 table)" }).waitFor();
    await dialog.getByText("Tout sélectionner").click();
    await search.fill("");
    await dialog.getByText("Tout sélectionner").click();
    await dialog.getByRole("button", { name: "Supprimer les données par défaut (2 tables)" }).click();
    await dialog.getByRole("button", { name: "Annuler" }).click();
    await dialog.getByText("3 tables, dont 2 avec des données par défaut").waitFor();
    await dialog.getByRole("button", { name: "Supprimer les données par défaut (2 tables)" }).click();
    await snap("remove-confirm");
    await dialog.getByRole("button", { name: "Supprimer", exact: true }).click();
    await dialog.getByText("3 tables, dont 0 avec des données par défaut").waitFor();
    assert.equal(await dialog.getByText("Données par défaut supprimées").count(), 2);
    await dialog.getByRole("button", { name: "Fermer" }).last().click();
    await page.getByTestId("table-seed-badge").first().waitFor({ state: "detached" });

    await page.goto(env.baseUrl);
    const tile = page.getByTestId("project-tile").filter({ hasText: "Boutique" });
    await tile.click({ button: "right" });
    await page.getByText("Mettre à la corbeille").click();
    const confirm = page.getByRole("dialog", { name: "Supprimer « Boutique » ?" });
    await snap("confirm");
    await confirm.getByRole("button", { name: "Annuler" }).click();
    await confirm.waitFor({ state: "detached" });
    assert.equal(await tile.count(), 1, "cancelling keeps the project");
    await tile.click({ button: "right" });
    await page.getByText("Mettre à la corbeille").click();
    await confirm.getByRole("button", { name: "Supprimer" }).click();
    await tile.waitFor({ state: "detached" });
  } finally {
    await env.teardown();
  }
});
