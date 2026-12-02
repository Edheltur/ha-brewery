<script lang="ts">
  import { on } from "svelte/events";
  import type { Readable } from "svelte/store";
  import type { SelectOption, SelectedEvent } from "./ha-select";
  import ProfileFixture from "./ProfileFixture.svelte";
  import ProfileOption from "./ProfileOption.svelte";
  import { profiles, recipeStyle } from "./profiles";

  let { selectedId, select, fixture }: {
    selectedId: Readable<string>;
    select: (id: string) => void;
    fixture: Readable<boolean>;
  } = $props();

  const options: SelectOption[] = profiles.map((profile) => ({
    value: profile.id,
    label: profile.title + (profile.bjcp_styles.includes(recipeStyle) ? " · подходит стилю" : ""),
  }));
  const selectReady = customElements.whenDefined("ha-select");
  const selected = $derived(profiles.find((profile) => profile.id === $selectedId));

  function listenSelected(element: HTMLElement) {
    return on(element, "selected", (event: SelectedEvent) => {
      const id = event.detail.value;
      if (typeof id === "string" && profiles.some((profile) => profile.id === id)) {
        select(id);
      }
    });
  }
</script>

<section>
  {#await selectReady}
    <p role="status">Ожидание ha-select…</p>
  {:then}
    <ha-select label="Профиль воды" {options} value={$selectedId} {@attach listenSelected}></ha-select>
  {/await}
  {#if selected}
    <p aria-live="polite">
      Выбранный профиль:
      <ProfileOption profile={selected} matches={selected.bjcp_styles.includes(recipeStyle)} />
    </p>
    {#if $fixture}
      <ProfileFixture {profiles} {selected} />
    {/if}
  {/if}
</section>

<style>
  section {
    padding: var(--ha-space-4, 16px);
    background: var(--ha-card-background, var(--card-background-color, white));
    border: 1px solid var(--ha-card-border-color, transparent);
    border-radius: var(--ha-card-border-radius, 12px);
    color: var(--primary-text-color, #222);
  }

  ha-select {
    display: block;
  }

  p {
    margin: var(--ha-space-2, 8px) 0 0;
  }
</style>
