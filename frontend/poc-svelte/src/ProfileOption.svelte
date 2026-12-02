<script lang="ts">
  import type { WaterProfile } from "./profiles";

  let { profile, matches }: { profile: WaterProfile; matches: boolean } = $props();
</script>

<span>{profile.title}{matches ? " · подходит стилю" : ""}</span>
