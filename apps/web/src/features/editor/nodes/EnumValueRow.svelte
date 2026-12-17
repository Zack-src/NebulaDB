<script lang="ts" module>
  /**
   * The glyph stays tiny — two of these stack inside one 24px row — but the
   * *target* is widened with a pseudo-element, so the pointer has something to
   * hit. At `h-2.5 w-3.5` these were a 10x14px target, well under any usable
   * minimum.
   */
  const REORDER_BTN_CLASS =
    "nodrag relative flex h-3 w-4 items-center justify-center text-micro leading-none text-text-muted " +
    "transition-colors hover:text-text disabled:opacity-20 " +
    "before:absolute before:left-1/2 before:top-1/2 before:h-5 before:w-6 before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']";
</script>

<script lang="ts">
  import type { EnumValue } from "@nebuladb/shared";
  import EditableName from "@/features/editor/nodes/shared/EditableName.svelte";
  import {
    ROW_ACTIONS_CLASS,
    ROW_ACTION_BTN_CLASS,
    ROW_CLASS,
    ROW_NAME_CLASS,
  } from "@/features/editor/nodes/table/tableStyles";
  import Icon from "@/components/icons/Icon.svelte";
  import { TrashIcon } from "@/components/icons/Icons";
  import { useTranslation } from "@/i18n/i18n.svelte";

  let {
    value,
    isFirst,
    isLast,
    readOnly,
    onRename,
    onDelete,
    onMove,
  }: {
    value: EnumValue;
    isFirst: boolean;
    isLast: boolean;
    readOnly: boolean;
    onRename: (name: string) => void;
    onDelete: () => void;
    onMove: (direction: "up" | "down") => void;
  } = $props();

  const { t } = useTranslation();
</script>

<div class={ROW_CLASS}>
  {#if !readOnly}
    <!-- Where a column has its drag grip. -->
    <div class="invisible flex shrink-0 flex-col group-hover:visible focus-within:visible [@media(hover:none)]:visible">
      <button
        type="button"
        class={REORDER_BTN_CLASS}
        disabled={isFirst}
        onclick={() => onMove("up")}
        data-tooltip={t("enum.moveUp")}
      >
        ▲
      </button>
      <button
        type="button"
        class={REORDER_BTN_CLASS}
        disabled={isLast}
        onclick={() => onMove("down")}
        data-tooltip={t("enum.moveDown")}
      >
        ▼
      </button>
    </div>
  {/if}

  <EditableName
    name={value.name}
    {onRename}
    canEdit={!readOnly}
    isolate
    class={ROW_NAME_CLASS}
    data-tooltip={readOnly ? undefined : t("node.doubleClickToRename")}
  />

  {#if !readOnly}
    <div class={ROW_ACTIONS_CLASS}>
      <button
        type="button"
        class={`${ROW_ACTION_BTN_CLASS} hover:!text-danger`}
        onclick={onDelete}
        data-tooltip={t("enum.deleteValue")}
        aria-label={t("enum.deleteValue")}
      >
        <Icon icon={TrashIcon} size={11} />
      </button>
    </div>
  {/if}
</div>
