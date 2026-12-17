<script lang="ts">
  import { parseCsv, validateSeed, type SeedOptions, type Table, type TableSeedSummary } from "@nebuladb/shared";
  import Icon from "@/components/icons/Icon.svelte";
  import { DatabaseIcon } from "@/components/icons/Icons";
  import Modal from "@/components/overlays/Modal.svelte";
  import Badge from "@/components/ui/Badge.svelte";
  import Button from "@/components/ui/Button.svelte";
  import Checkbox from "@/components/ui/Checkbox.svelte";
  import Hint from "@/components/ui/Hint.svelte";
  import { describeApiError } from "@/i18n/serverErrorMessages";
  import { useTranslation } from "@/i18n/i18n.svelte";
  import { readSeedFromDatabase, saveSeed } from "@/services/seedsApi";

  /**
   * Which tables of the schema have initial data — and, for someone who may read
   * the database, "take the rows it holds" for several tables in one go. Each
   * table is read, checked and saved on its own: one failure does not stop the others.
   */
  let {
    projectId,
    tables,
    seeds,
    editable,
    database = null,
    onManage,
    onChanged,
    onClose,
  }: {
    projectId: string;
    tables: readonly Table[];
    seeds: ReadonlyMap<string, TableSeedSummary>;
    editable: (tableId: string) => boolean;
    /** The workspace's current database, when this user may read its rows and edit the project. */
    database?: { id: string; name: string } | null;
    onManage: (tableId: string) => void;
    onChanged: () => void;
    onClose: () => void;
  } = $props();

  const { t } = useTranslation();

  type Outcome = { tone: "muted" | "success" | "warning" | "danger"; message: string };
  let selected = $state.raw<ReadonlySet<string>>(new Set());
  let outcomes = $state.raw<ReadonlyMap<string, Outcome>>(new Map());
  let progress = $state<{ done: number; total: number } | null>(null);
  const running = $derived(progress !== null);

  // Tables with initial data first, then by name.
  const sorted = $derived(
    [...tables].sort((a, b) => Number(seeds.has(b.id)) - Number(seeds.has(a.id)) || a.name.localeCompare(b.name)),
  );
  const seededCount = $derived(tables.filter((table) => seeds.has(table.id)).length);
  const selectable = $derived(tables.filter((table) => editable(table.id)));
  const chosen = $derived(selectable.filter((table) => selected.has(table.id)));

  function toggle(tableId: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(tableId);
    else next.delete(tableId);
    selected = next;
  }

  function report(tableId: string, outcome: Outcome) {
    outcomes = new Map(outcomes).set(tableId, outcome);
  }

  async function take(table: Table, connectionId: string): Promise<Outcome> {
    const read = await readSeedFromDatabase(projectId, table.id, connectionId);
    if (read.rowCount === 0) return { tone: "muted", message: t("seeds.overview.empty") };
    const options: SeedOptions = {
      separator: ",",
      header: true,
      mapping: read.mapping,
      mode: seeds.get(table.id)?.options.mode ?? "if-empty",
    };
    const check = validateSeed(table, parseCsv(read.content, ","), options);
    if (check.issues.some((issue) => issue.severity === "error")) {
      return { tone: "danger", message: t("seeds.overview.invalid") };
    }
    await saveSeed(projectId, table.id, { content: read.content, options });
    const notes = [
      t("seeds.overview.saved", { count: read.rowCount }),
      read.truncated ? t("seeds.fromDatabase.truncated", { count: read.rowCount }) : null,
      read.skippedColumns.length > 0 ? t("seeds.fromDatabase.skipped", { columns: read.skippedColumns.join(", ") }) : null,
    ].filter(Boolean);
    return { tone: notes.length > 1 ? "warning" : "success", message: notes.join(" · ") };
  }

  async function run() {
    if (!database || running) return;
    // Fixed at the click: the schema may change under the dialog while it works.
    const connectionId = database.id;
    const queue = chosen;
    outcomes = new Map();
    progress = { done: 0, total: queue.length };
    for (const [index, table] of queue.entries()) {
      report(table.id, { tone: "muted", message: t("seeds.overview.pending") });
      try {
        report(table.id, await take(table, connectionId));
      } catch (err) {
        report(table.id, { tone: "danger", message: describeApiError(err, t) });
      }
      progress = { done: index + 1, total: queue.length };
    }
    progress = null;
    selected = new Set();
    onChanged();
  }

  const TONE_CLASS: Record<Outcome["tone"], string> = {
    muted: "text-text-muted",
    success: "text-success",
    warning: "text-warning",
    danger: "text-danger",
  };
</script>

<Modal title={t("seeds.overview.title")} {onClose} wide dismissable={!running}>
  <div class="flex flex-col gap-3 text-body-sm">
    <p class="m-0 rounded-sm border border-border bg-surface-raised p-2.5 font-semibold" data-testid="seed-recap">
      {t("seeds.overview.recap", { count: tables.length, seeded: seededCount })}
    </p>
    {#if database}
      <Hint>{t("seeds.overview.hint", { database: database.name })}</Hint>
      <Checkbox
        checked={chosen.length > 0 && chosen.length === selectable.length}
        indeterminate={chosen.length > 0 && chosen.length < selectable.length}
        disabled={running || selectable.length === 0}
        onChange={(on) => (selected = new Set(on ? selectable.map((table) => table.id) : []))}
      >
        {t("seeds.overview.selectAll")}
      </Checkbox>
    {/if}

    <ul class="m-0 max-h-[50vh] list-none divide-y divide-border overflow-y-auto rounded-sm border border-border p-0">
      {#each sorted as table (table.id)}
        {@const seed = seeds.get(table.id)}
        {@const outcome = outcomes.get(table.id)}
        <li class="px-2.5 py-1.5">
          <div class="flex items-center gap-2">
            {#if database}
              <Checkbox
                checked={selected.has(table.id)}
                disabled={running || !editable(table.id)}
                aria-label={t("seeds.overview.select", { table: table.name })}
                onChange={(on) => toggle(table.id, on)}
              />
            {/if}
            <span class="min-w-0 flex-1 truncate font-mono text-xs">{table.name}</span>
            {#if seed}
              <Badge tone="success">{t("seeds.overview.rows", { count: seed.rowCount })}</Badge>
            {:else}
              <Badge tone="muted">{t("seeds.overview.none")}</Badge>
            {/if}
            <Button size="sm" variant="ghost" disabled={running} onclick={() => onManage(table.id)}>
              {t("seeds.overview.open")}
            </Button>
          </div>
          {#if outcome}
            <p class={`m-0 mt-0.5 text-caption ${TONE_CLASS[outcome.tone]}`} role="status">{outcome.message}</p>
          {/if}
        </li>
      {/each}
    </ul>

    <div class="flex items-center justify-end gap-2 border-t border-border pt-3">
      <Button size="sm" variant="ghost" onclick={onClose} disabled={running}>{t("seeds.overview.close")}</Button>
      {#if database}
        <Button size="sm" variant="primary" onclick={() => void run()} disabled={running || chosen.length === 0}>
          <Icon icon={DatabaseIcon} size={13} />
          {progress ? t("seeds.overview.running", progress) : t("seeds.overview.run", { count: chosen.length })}
        </Button>
      {/if}
    </div>
  </div>
</Modal>
