<script lang="ts">
  import { parseCsv, validateSeed, type SeedOptions, type Table, type TableSeedSummary } from "@nebuladb/shared";
  import Icon from "@/components/icons/Icon.svelte";
  import { DatabaseIcon } from "@/components/icons/Icons";
  import Modal from "@/components/overlays/Modal.svelte";
  import Badge from "@/components/ui/Badge.svelte";
  import Button from "@/components/ui/Button.svelte";
  import Checkbox from "@/components/ui/Checkbox.svelte";
  import Hint from "@/components/ui/Hint.svelte";
  import Input from "@/components/ui/Input.svelte";
  import { describeApiError } from "@/i18n/serverErrorMessages";
  import { useTranslation } from "@/i18n/i18n.svelte";
  import { ApiError } from "@/services/ApiError";
  import { deleteSeed, readSeedFromDatabase, saveSeed } from "@/services/seedsApi";

  /**
   * Which tables of the schema have initial data — and, for someone who may read
   * the database, "take the rows it holds" for several tables in one go. Each
   * table is read, checked and saved on its own: one failure does not stop the others.
   * Whoever may edit the project can also remove the initial data of several tables at once.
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
  let progress = $state<{ kind: "take" | "remove"; done: number; total: number } | null>(null);
  const running = $derived(progress !== null);
  let confirming = $state(false);
  let search = $state("");

  // Tables with initial data first, then by name.
  const sorted = $derived(
    [...tables].sort((a, b) => Number(seeds.has(b.id)) - Number(seeds.has(a.id)) || a.name.localeCompare(b.name)),
  );
  // Case and accents do not count: "pre" finds "Préférences".
  const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const visible = $derived.by(() => {
    const query = fold(search.trim());
    return query ? sorted.filter((table) => fold(table.name).includes(query)) : sorted;
  });
  const seededCount = $derived(tables.filter((table) => seeds.has(table.id)).length);
  // Without a database to read, removing is the only bulk action: only tables with initial data can be ticked.
  const selectable = $derived(tables.filter((table) => editable(table.id) && (database !== null || seeds.has(table.id))));
  const selectableIds = $derived(new Set(selectable.map((table) => table.id)));
  const chosen = $derived(selectable.filter((table) => selected.has(table.id)));
  // "Select all" is about the rows on screen; what was ticked before a search stays ticked.
  const visibleSelectable = $derived(visible.filter((table) => selectableIds.has(table.id)));
  const visibleChosen = $derived(visibleSelectable.filter((table) => selected.has(table.id)).length);
  const removable = $derived(chosen.filter((table) => seeds.has(table.id)));

  function toggle(tableId: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(tableId);
    else next.delete(tableId);
    selected = next;
    confirming = false;
  }

  function report(tableId: string, outcome: Outcome) {
    outcomes = new Map(outcomes).set(tableId, outcome);
  }

  /** How many times one request waits for a rate limit to pass before its table is reported as failed. */
  const RATE_LIMIT_RETRIES = 5;

  /**
   * Runs one request of a bulk action. A big schema can reach a per-minute
   * limit: the request was refused before doing anything, so it is waited out
   * and sent again rather than failing the table.
   */
  async function patiently<T>(tableId: string, call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 429 || attempt >= RATE_LIMIT_RETRIES) throw err;
        const asked = Number(err.details.retryAfterSeconds);
        for (let left = Math.min(asked > 0 ? asked : 15, 65); left > 0; left--) {
          report(tableId, { tone: "warning", message: t("seeds.overview.waiting", { seconds: left }) });
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        report(tableId, { tone: "muted", message: t("seeds.overview.pending") });
      }
    }
  }

  async function take(table: Table, connectionId: string): Promise<Outcome> {
    const read = await patiently(table.id, () => readSeedFromDatabase(projectId, table.id, connectionId));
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
    await patiently(table.id, () => saveSeed(projectId, table.id, { content: read.content, options }));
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
    confirming = false;
    outcomes = new Map();
    progress = { kind: "take", done: 0, total: queue.length };
    for (const [index, table] of queue.entries()) {
      report(table.id, { tone: "muted", message: t("seeds.overview.pending") });
      try {
        report(table.id, await take(table, connectionId));
      } catch (err) {
        report(table.id, { tone: "danger", message: describeApiError(err, t) });
      }
      progress = { kind: "take", done: index + 1, total: queue.length };
    }
    progress = null;
    selected = new Set();
    onChanged();
  }

  async function remove() {
    if (running) return;
    const queue = removable;
    confirming = false;
    outcomes = new Map();
    progress = { kind: "remove", done: 0, total: queue.length };
    for (const [index, table] of queue.entries()) {
      report(table.id, { tone: "muted", message: t("seeds.overview.pending") });
      try {
        await patiently(table.id, () => deleteSeed(projectId, table.id));
        report(table.id, { tone: "success", message: t("seeds.overview.removed") });
      } catch (err) {
        report(table.id, { tone: "danger", message: describeApiError(err, t) });
      }
      progress = { kind: "remove", done: index + 1, total: queue.length };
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
    {/if}
    <Input
      inputSize="sm"
      type="search"
      placeholder={t("seeds.overview.search")}
      aria-label={t("seeds.overview.search")}
      bind:value={search}
    />
    {#if selectable.length > 0}
      <Checkbox
        checked={visibleChosen > 0 && visibleChosen === visibleSelectable.length}
        indeterminate={visibleChosen > 0 && visibleChosen < visibleSelectable.length}
        disabled={running || visibleSelectable.length === 0}
        onChange={(on) => {
          const next = new Set(selected);
          for (const table of visibleSelectable) {
            if (on) next.add(table.id);
            else next.delete(table.id);
          }
          selected = next;
          confirming = false;
        }}
      >
        {t("seeds.overview.selectAll")}
      </Checkbox>
    {/if}

    <ul class="m-0 max-h-[50vh] list-none divide-y divide-border overflow-y-auto rounded-sm border border-border p-0">
      {#each visible as table (table.id)}
        {@const seed = seeds.get(table.id)}
        {@const outcome = outcomes.get(table.id)}
        <li class="px-2.5 py-1.5">
          <div class="flex items-center gap-2">
            {#if database || selectable.length > 0}
              <Checkbox
                checked={selectableIds.has(table.id) && selected.has(table.id)}
                disabled={running || !selectableIds.has(table.id)}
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
      {:else}
        <li class="px-2.5 py-3 text-center text-text-muted">{t("seeds.overview.noMatch")}</li>
      {/each}
    </ul>

    {#if confirming && removable.length > 0}
      <div class="flex items-center gap-2 rounded-sm border border-danger/45 bg-danger-light p-2.5" role="alert">
        <span class="min-w-0 flex-1">{t("seeds.overview.removeConfirm", { count: removable.length })}</span>
        <Button size="sm" variant="ghost" onclick={() => (confirming = false)}>{t("seeds.overview.cancel")}</Button>
        <Button size="sm" variant="danger" onclick={() => void remove()}>{t("seeds.overview.confirm")}</Button>
      </div>
    {/if}

    <div class="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
      <Button size="sm" variant="ghost" onclick={onClose} disabled={running}>{t("seeds.overview.close")}</Button>
      {#if selectable.length > 0 || progress?.kind === "remove"}
        <Button
          size="sm"
          variant="danger-ghost"
          onclick={() => (confirming = true)}
          disabled={running || confirming || removable.length === 0}
        >
          {progress?.kind === "remove"
            ? t("seeds.overview.removing", { done: progress.done, total: progress.total })
            : t("seeds.overview.remove", { count: removable.length })}
        </Button>
      {/if}
      {#if database}
        <Button size="sm" variant="primary" onclick={() => void run()} disabled={running || chosen.length === 0}>
          <Icon icon={DatabaseIcon} size={13} />
          {progress?.kind === "take"
            ? t("seeds.overview.running", { done: progress.done, total: progress.total })
            : t("seeds.overview.run", { count: chosen.length })}
        </Button>
      {/if}
    </div>
  </div>
</Modal>
