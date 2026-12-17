<script lang="ts" module>
  const DEFAULT_COLOR = "#f59e0b";
</script>

<script lang="ts">
  import EditableName from "@/features/editor/nodes/shared/EditableName.svelte";
  import { NodeResizer, type NodeProps } from "@xyflow/svelte";
  import ColorSwatchPicker from "@/components/inputs/ColorSwatchPicker.svelte";
  import type { ZoneNodeType } from "@/features/editor/nodes/nodeTypes";
  import { useTranslation } from "@/i18n/i18n.svelte";

  let { data, selected = false }: NodeProps<ZoneNodeType> = $props();

  const { t } = useTranslation();
  const zone = $derived(data.zone);
  let editing = $state(false);
  const color = $derived(zone.style?.color ?? DEFAULT_COLOR);
</script>

<NodeResizer
  minWidth={80}
  minHeight={80}
  isVisible={selected && !data.readOnly}
  onResizeEnd={(_, params) => data.onResize({ x: params.x, y: params.y }, { width: params.width, height: params.height })}
/>
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="relative box-border h-full w-full rounded-lg"
  style:background="{color}1f"
  style:border="1.5px dashed {zone.style?.borderColor ?? color}"
  ondblclick={() => {
    if (!data.readOnly) editing = true;
  }}
>
  <div class="absolute left-2.5 top-2 flex items-center gap-1.5" style:color>
    <EditableName
      name={zone.label}
      onRename={data.onLabelChange}
      canEdit={!data.readOnly}
      bind:editing
      class="text-[calc(12.5px_*_var(--canvas-font-scale))] font-bold tracking-[-0.01em]"
      data-tooltip={data.readOnly ? undefined : t("node.doubleClickToRename")}
    />
    {#if !data.readOnly}
      <ColorSwatchPicker
        value={color}
        onChange={data.onColorChange}
        palette={data.palette}
        onPaletteChange={data.onPaletteChange}
        triggerClassName="h-[15px] w-[15px] cursor-pointer rounded-full border-[1.5px] border-white/80 bg-none p-0 shadow-xs"
        tooltip={t("zone.color")}
      />
    {/if}
  </div>
</div>
