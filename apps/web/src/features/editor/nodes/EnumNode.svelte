<script lang="ts" module>
  /** An enum's header colour: distinct from tables (slate by default) and zones (amber). */
  const HEADER_COLOR = "#0e7490";
  const ACCENT = "#06b6d4";
</script>

<script lang="ts">
  import type { NodeProps } from "@xyflow/svelte";
  import Icon from "@/components/icons/Icon.svelte";
  import { TagIcon } from "@/components/icons/Icons";
  import EditableName from "@/features/editor/nodes/shared/EditableName.svelte";
  import NodeAddButton from "@/features/editor/nodes/shared/NodeAddButton.svelte";
  import NodeHeader from "@/features/editor/nodes/shared/NodeHeader.svelte";
  import type { EnumNodeType } from "@/features/editor/nodes/nodeTypes";
  import {
    TABLE_NAME_CLASS,
    TABLE_NODE_CLASS,
    TABLE_NODE_SELECTED_CLASS,
  } from "@/features/editor/nodes/table/tableStyles";
  import { useTranslation } from "@/i18n/i18n.svelte";
  import EnumValueRow from "./EnumValueRow.svelte";

  /** One enum on the canvas: drawn with the same parts as a table, with values for rows. */
  let { data, selected = false }: NodeProps<EnumNodeType> = $props();

  const { t } = useTranslation();
  const enumDef = $derived(data.enumDef);
  const readOnly = $derived(Boolean(data.readOnly));
  let renaming = $state(false);
</script>

<div
  class={`${TABLE_NODE_CLASS} ${selected ? TABLE_NODE_SELECTED_CLASS : ""}`}
  style:border-color={selected ? ACCENT : undefined}
>
  <NodeHeader
    color={HEADER_COLOR}
    ondblclick={() => {
      if (!readOnly) renaming = true;
    }}
  >
    <Icon icon={TagIcon} size={12} class="shrink-0" />
    <EditableName
      name={enumDef.name}
      onRename={data.onRename}
      canEdit={!readOnly}
      bind:editing={renaming}
      class={TABLE_NAME_CLASS}
      data-tooltip={readOnly ? undefined : t("node.doubleClickToRename")}
    />
  </NodeHeader>

  {#if enumDef.values.length === 0}
    <div class="border-t border-border px-2.5 py-1.5 text-[calc(11px_*_var(--canvas-font-scale))] italic text-text-muted">
      {t("enum.empty")}
    </div>
  {/if}
  {#each enumDef.values as v, i (v.id)}
    <EnumValueRow
      value={v}
      isFirst={i === 0}
      isLast={i === enumDef.values.length - 1}
      {readOnly}
      onRename={(name) => data.onRenameValue(v.id, name)}
      onDelete={() => data.onDeleteValue(v.id)}
      onMove={(direction) => data.onReorderValue(v.id, direction)}
    />
  {/each}

  {#if !readOnly}
    <NodeAddButton label={t("enum.addValue")} onAdd={data.onAddValue} />
  {/if}
</div>
