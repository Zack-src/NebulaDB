<script lang="ts" module>
  const ACCENT = "#a855f7"; // accent-purple — distinct from zones (amber) and enums (cyan)
</script>

<script lang="ts">
  import EditableName from "@/features/editor/nodes/shared/EditableName.svelte";
  import type { NodeProps } from "@xyflow/svelte";
  import type { TableGroupNodeType } from "@/features/editor/nodes/nodeTypes";
  import { useTranslation } from "@/i18n/i18n.svelte";

  /**
   * A dashed outline around a group's member tables, purely derived — the
   * node builder computes this node's position/size from wherever its member
   * tables currently sit, so unlike Zone there's nothing to drag or resize
   * here: `draggable: false` and the box itself is `pointer-events: none` so
   * clicks fall through to whatever table is actually underneath. Only the
   * label pill is interactive.
   */
  let { data }: NodeProps<TableGroupNodeType> = $props();

  const { t } = useTranslation();
  const group = $derived(data.group);
  const readOnly = $derived(Boolean(data.readOnly));
</script>

<div class="pointer-events-none relative h-full w-full">
  <div class="absolute inset-0 rounded-xl" style:border="1.5px dashed {ACCENT}70" style:background="{ACCENT}0a"></div>
  <!-- `nopan`: a group is not draggable, so the flow does not mark it as one — without it a double-click on
       the label zooms the canvas (and stops there) instead of opening the rename. -->
  <div
    class="nopan pointer-events-auto absolute -top-3 left-3 flex items-center gap-1.5 rounded-full border px-2 py-0.5 shadow-sm"
    style:background="var(--color-surface)"
    style:border-color="{ACCENT}80"
    style:color={ACCENT}
  >
    <EditableName
      name={group.name}
      onRename={data.onRename}
      canEdit={!readOnly}
      class="text-caption font-bold"
      data-tooltip={readOnly ? undefined : t("node.doubleClickToRename")}
    >
      {group.name} · {data.memberCount}
    </EditableName>
    {#if !readOnly}
      <button
        type="button"
        class="nodrag flex h-4 w-4 items-center justify-center rounded-full text-body leading-none text-text-muted transition-colors hover:bg-danger-light hover:text-danger"
        onclick={data.onUngroup}
        data-tooltip={t("tableGroup.ungroup")}
        aria-label={t("tableGroup.ungroup")}
      >
        ×
      </button>
    {/if}
  </div>
</div>
