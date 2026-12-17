<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import { prefersDarkText } from "@/utils/color";
  import { TABLE_HEADER_CLASS } from "@/features/editor/nodes/table/tableStyles";

  /** The coloured header of a box on the canvas (table, enum, MCD entity). The text colour follows the background. */
  let { color, children, ...rest }: HTMLAttributes<HTMLDivElement> & { color: string } = $props();
</script>

<div
  class={TABLE_HEADER_CLASS}
  style:background={color}
  style:color={prefersDarkText(color) ? "var(--color-text-on-light)" : "#ffffff"}
  {...rest}
>
  {@render children?.()}
</div>
