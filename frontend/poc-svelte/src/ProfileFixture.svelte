<script lang="ts">
  import type { WaterProfile } from "./profiles";

  let { profiles, selected }: {
    profiles: readonly WaterProfile[];
    selected: WaterProfile;
  } = $props();

  let element: HTMLElement;

  $effect(() => {
    const node = element;
    const values = { profiles, selected };
    let active = true;
    void customElements.whenDefined("brewery-poc-profile-fixture").then(() => {
      if (active) Object.assign(node, values);
    });

    return () => { active = false; };
  });
</script>

<brewery-poc-profile-fixture bind:this={element}></brewery-poc-profile-fixture>
