<script lang="ts">
  import Icon from "@/components/icons/Icon.svelte";
  import { PlusIcon } from "@/components/icons/Icons";
  import { TABLE_ADD_BTN_CLASS, TABLE_FOOTER_CLASS } from "@/features/editor/nodes/table/tableStyles";

  /** The "add a row" footer of a box on the canvas. An editing affordance: left out of image and PDF exports (`canvasImageExport.ts`). */
  let { label, onAdd, tooltip }: { label: string; onAdd: () => void; tooltip?: string } = $props();
</script>

<div class={TABLE_FOOTER_CLASS} data-export-hidden>
  <button
    type="button"
    class={`${TABLE_ADD_BTN_CLASS} nodrag`}
    onclick={(event) => {
      event.stopPropagation();
      onAdd();
    }}
    data-tooltip={tooltip}
  >
    <Icon icon={PlusIcon} size={12} />
    {label}
  </button>
</div>
