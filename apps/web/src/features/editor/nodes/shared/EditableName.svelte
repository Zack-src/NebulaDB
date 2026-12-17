<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLAttributes } from "svelte/elements";
  import { MAX_NAME_LENGTH } from "@nebuladb/shared";
  import { useDraftValue } from "@/hooks/draftValue.svelte";
  import InlineNameInput from "./InlineNameInput.svelte";

  /**
   * The name of anything on the canvas (table, column, enum, enum value, zone, group): text at rest,
   * a field in its place after a double-click. Enter or leaving the field saves, Escape cancels.
   * What renaming *does* is the caller's business (`onRename`), and so is who may do it (`canEdit`).
   *
   * `editing` is bindable for the nodes where a larger area than the text opens the field (a table's
   * whole header, a zone's whole box). `isolate` keeps clicks and keys from reaching the element
   * around the name, for names inside a row that has gestures of its own.
   */
  let {
    name,
    onRename,
    canEdit = true,
    editing = $bindable(false),
    isolate = false,
    class: className = "",
    children,
    ...rest
  }: Omit<HTMLAttributes<HTMLSpanElement>, "class" | "children"> & {
    name: string;
    onRename: (name: string) => void;
    canEdit?: boolean;
    editing?: boolean;
    isolate?: boolean;
    class?: string;
    /** What is shown at rest, when it is more than the name itself. */
    children?: Snippet;
  } = $props();

  const draft = useDraftValue(
    () => name,
    (next) => onRename(next ?? ""),
  );
</script>

{#if editing}
  <InlineNameInput
    reserve={name}
    class={`nodrag ${className}`}
    bind:value={draft.value}
    maxlength={MAX_NAME_LENGTH}
    onclick={(event) => {
      if (isolate) event.stopPropagation();
    }}
    onblur={() => {
      draft.commit();
      editing = false;
    }}
    onkeydown={(event) => {
      if (isolate) event.stopPropagation();
      draft.handleKeyDown(event);
      if (event.key === "Enter") editing = false;
      if (event.key === "Escape") {
        draft.setValue(name);
        editing = false;
      }
    }}
  />
{:else}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <span
    class={className}
    ondblclick={(event) => {
      if (!canEdit) return;
      if (isolate) event.stopPropagation();
      editing = true;
    }}
    {...rest}
  >
    {#if children}{@render children()}{:else}{name}{/if}
  </span>
{/if}
