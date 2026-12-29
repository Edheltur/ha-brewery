<script setup lang="ts">
import BatchActionRow from "./batch-action-row.vue";
import MoreActions from "../../shared/components/more-actions.vue";
import IngredientTable from "../recipe/ingredient-table.vue";
import RecipeShopping from "../recipe/recipe-shopping.vue";
import type { ShoppingDraft } from "../recipe/shopping-draft";
import WaterSaltTable from "../water/water-salt-table.vue";
import { useRecipeScreenUi } from "../../shared/components/recipe-screen-ui";
import type { Commands } from "../../websocket/models.jsonschema";

type Batch = Commands["brewery/batches/get"]["result"];

defineProps<{
  batch: Batch;
  savedRecipe?: Batch["effective_recipe"];
  savedDoses: InstanceType<typeof WaterSaltTable>["$props"]["doses"];
  vesselLabels?: InstanceType<typeof WaterSaltTable>["$props"]["vesselLabels"];
  visible: boolean;
  stale: boolean;
  disabled: boolean;
}>();
const shoppingDraft = defineModel<ShoppingDraft>("shoppingDraft");
const { hass, i18n, onlineContext } = useRecipeScreenUi();
</script>

<template>
  <div
    v-show="visible"
    id="batch-panel-ingredients"
    role="tabpanel"
    aria-labelledby="batch-tab-ingredients"
    tabindex="0"
  >
    <template v-if="savedRecipe && hass">
      <IngredientTable
        :recipe="savedRecipe.beerjson"
        :unknown-hop-aa-indices="batch.unknown_hop_aa_indices"
        :scaled="(batch.batch.recipe_scale ?? 1) !== 1"
        :language="hass.language"
        :number-format="hass.locale?.number_format"
        :i18n="i18n"
      />
      <WaterSaltTable v-if="savedDoses.length" :doses="savedDoses" :vessel-labels="vesselLabels" />
      <RecipeShopping
        :recipe="savedRecipe.beerjson"
        :unknown-hop-aa-indices="batch.unknown_hop_aa_indices"
        v-model:draft="shoppingDraft"
        :source-id="`batch:${batch.batch.id}:${savedRecipe.id}`"
        :stale="stale || hass.connection?.connected === false"
        :disabled="disabled"
        :visible="visible"
      >
        <template #actions="{ count, sending, loading, send, sendDisabled, canOpenList, openList }">
          <BatchActionRow v-if="visible && (count || sending || canOpenList)">
            <template v-if="count || sending" #primary>
              <ha-button
                class="brewery-button-wrap brewery-button-wrap-roomy"
                appearance="filled"
                variant="brand"
                :disabled.prop="sendDisabled"
                :aria-busy="sending"
                :loading.prop="loading"
                @click="send"
              >
                {{ i18n.t("ui.shopping.send", { count }) }}
              </ha-button>
            </template>
            <template v-if="canOpenList" #more>
              <MoreActions :disabled="!onlineContext" @select="openList">
                <ha-dropdown-item value="open" :disabled="!onlineContext">
                  {{ i18n.t("tasks.actions.open_shopping_list") }}
                </ha-dropdown-item>
              </MoreActions>
            </template>
          </BatchActionRow>
        </template>
      </RecipeShopping>
    </template>
    <p v-else-if="batch.scaling_outdated" role="alert">
      {{ i18n.t("ui.planning.scaling_outdated") }}
    </p>
  </div>
</template>
