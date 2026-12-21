# Адреса замен BREW-0201

Строки указаны на базе 1dbea0e. A — адрес входит в общий план и требует полного доказательства Chromium на назначенном сценарии. B — составное значение, локальный алиас, вычисление или перекрытый каскадом shorthand. Остаток A — одно значение px, которому ещё нужен сценарий с однозначным активным потребителем и доказательством CSSOM. Совпадение пикселей B не закрывает остаток A.

| ID | Файл и строка | Правило | Свойство | Было → стало | Приёмка |
| --- | --- | --- | --- | --- | --- |
| 00 | context-message.vue:37 | `.message` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 01 | forms/brewery-form.vue:645 | `.field` | `margin-bottom` | `16px` → `var(--ha-space-4, 16px)` | Остаток A |
| 02 | forms/brewery-form.vue:661 | `label` | `margin-bottom` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 03 | forms/brewery-form.vue:676 | `.input, .actions` | `gap` | `8px` → `var(--ha-space-2, 8px)` | B · CSSOM сериализует список селекторов иначе |
| 04 | forms/brewery-form.vue:684 | `.stacked-actions` | `margin-block-start` | `16px` → `var(--ha-space-4, 16px)` | A · water-planning |
| 05 | forms/brewery-form.vue:685 | `.stacked-actions` | `padding-block-start` | `12px` → `var(--ha-space-3, 12px)` | A · water-planning |
| 06 | forms/brewery-form.vue:769 | `.row-help` | `margin-block-end` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 07 | forms/decimal-input.vue:219 | `.decimal` | `--field-padding` | `8px` → `var(--ha-space-2, 8px)` | B · локальный алиас |
| 08 | forms/decimal-input.vue:220 | `.decimal` | `--field-gap` | `8px` → `var(--ha-space-2, 8px)` | B · локальный алиас |
| 09 | forms/decimal-input.vue:285 | `.heading` | `padding-block-start` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 10 | forms/decimal-input.vue:297 | `.helper` | `margin-block-start` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 11 | recipe-ingredients.vue:166 | `.recipe-style` | `gap` | `4px 12px` → `var(--ha-space-1, 4px) var(--ha-space-3, 12px)` | B · составное значение |
| 12 | screens/batch-calendar.vue:40 | `.batch-calendar` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · spacing-catalog |
| 13 | screens/batch-planning.vue:2635 | `.creation-heading` | `gap` | `12px` → `var(--ha-space-3, 12px)` | Остаток A |
| 14 | screens/batch-planning.vue:2636 | `.creation-heading` | `margin-block-end` | `16px` → `var(--ha-space-4, 16px)` | Остаток A |
| 15 | screens/batch-planning.vue:2660 | `.batch-tabs` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | A · spacing-batch-overview |
| 16 | screens/batch-planning.vue:2664 | `.batch-actions` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · spacing-batch-overview |
| 17 | screens/batch-planning.vue:2665 | `.batch-actions` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | A · spacing-batch-overview |
| 18 | screens/batch-planning.vue:2694 | `:deep([data-form-row="mash_ph_lower"] > .field)` | `margin-bottom` | `8px` → `var(--ha-space-2, 8px)` | B · :deep() компилируется в другой селектор |
| 19 | screens/batch-planning.vue:2701 | `.editor-heading` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · water-planning |
| 20 | screens/batch-planning.vue:2718 | `.water-metrics` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 21 | screens/batch-planning.vue:2719 | `.water-metrics` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | Остаток A |
| 22 | screens/batch-planning.vue:2738 | `.scale-unavailable` | `gap` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 23 | screens/batch-planning.vue:2746 | `.mineralization` | `margin-block-start` | `12px` → `var(--ha-space-3, 12px)` | A · water-planning |
| 24 | screens/batch-planning.vue:2750 | `.mineralization h4` | `margin-block` | `8px` → `var(--ha-space-2, 8px)` | A · water-planning |
| 25 | screens/brew-addition-row.vue:60 | `.addition-content` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 26 | screens/brew-controls.vue:1327 | `.kettle` | `gap` | `6px 12px` → `6px var(--ha-space-3, 12px)` | B · составное значение |
| 27 | screens/brew-controls.vue:1352 | `.stage` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · sparge |
| 28 | screens/brew-controls.vue:1399 | `.measurement-destination` | `gap` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 29 | screens/brew-measurement-detail.vue:82 | `.measurement-detail` | `gap` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 30 | screens/brew-measurement-detail.vue:92 | `.results:not(.sample-results), .results > span.density` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 31 | screens/brew-measurement-detail.vue:95 | `.results:not(.sample-results)` | `column-gap` | `16px` → `var(--ha-space-4, 16px)` | Остаток A |
| 32 | screens/brew-measurement-detail.vue:105 | `.readings` | `row-gap` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 33 | screens/brew-measurement-detail.vue:111 | `@container (min-width: 34em) / .measurement-detail:not(.sample) .readings` | `column-gap` | `12px` → `var(--ha-space-3, 12px)` | B · container query работает только на достаточной ширине |
| 34 | screens/brew-measurement-detail.vue:123 | `.readings dd` | `column-gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 35 | screens/brew-measurement-detail.vue:143 | `.sample-results` | `gap` | `4px 16px` → `var(--ha-space-1, 4px) var(--ha-space-4, 16px)` | B · составное значение |
| 36 | screens/brew-measurement-detail.vue:173 | `.sample .readings > div` | `gap` | `0 8px` → `0 var(--ha-space-2, 8px)` | B · составное значение |
| 37 | screens/brew-measurements.vue:78 | `.measurements` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 38 | screens/brew-measurements.vue:79 | `.measurements` | `margin-block` | `4px` → `var(--ha-space-1, 4px)` | Остаток A |
| 39 | screens/brew-measurements.vue:85 | `.measurements li` | `padding-block` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 40 | screens/brew-measurements.vue:93 | `header` | `gap` | `4px 12px` → `var(--ha-space-1, 4px) var(--ha-space-3, 12px)` | B · составное значение |
| 41 | screens/brew-operation-row.vue:42 | `.operation` | `gap` | `12px` → `var(--ha-space-3, 12px)` | Остаток A |
| 42 | screens/brew-operation-row.vue:45 | `.operation` | `padding` | `8px 12px` → `var(--ha-space-2, 8px) var(--ha-space-3, 12px)` | B · составное значение |
| 43 | screens/brew-operation-row.vue:64 | `.operation.compact` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 44 | screens/brew-operation-row.vue:65 | `.operation.compact` | `padding` | `6px 4px` → `6px var(--ha-space-1, 4px)` | B · составное значение |
| 45 | screens/brew-program.vue:230 | `h4` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 46 | screens/brew-program.vue:341 | `dl` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 47 | screens/recipe-catalog.vue:490 | `.catalog-heading` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · spacing-catalog |
| 48 | screens/recipe-catalog.vue:497 | `.catalog-region + .catalog-region` | `margin-block-start` | `16px` → `var(--ha-space-4, 16px)` | A · spacing-catalog |
| 49 | screens/recipe-catalog.vue:501 | `.recipes, .batches` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | B · CSSOM сериализует список селекторов иначе |
| 50 | screens/recipe-details.vue:299 | `.planning-actions` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · recipe |
| 51 | screens/recipe-details.vue:300 | `.planning-actions` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | A · recipe |
| 52 | screens/recipe-import.vue:334 | `@media (any-hover: hover) and (any-pointer: fine) / .drop-target` | `gap` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 53 | screens/recipe-import.vue:335 | `@media (any-hover: hover) and (any-pointer: fine) / .drop-target` | `padding` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 54 | screens/recipe-import.vue:337 | `@media (any-hover: hover) and (any-pointer: fine) / .drop-target` | `border-radius` | `8px` → `var(--ha-border-radius-md, 8px)` | Остаток A |
| 55 | screens/recipe-import.vue:350 | `.selected-file` | `column-gap` | `4px` → `var(--ha-space-1, 4px)` | A · import-selected |
| 56 | screens/recipe-import.vue:370 | `ha-radio-group` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | A · import-selected |
| 57 | screens/recipe-screen.vue:106 | `.card` | `padding` | `16px` → `var(--ha-space-4, 16px)` | A · recipe |
| 58 | screens/recipe-screen.vue:135 | `.heading` | `margin-bottom` | `12px` → `var(--ha-space-3, 12px)` | A · recipe |
| 59 | screens/recipe-screen.vue:141 | `.navigation` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 60 | screens/recipe-screen.vue:149 | `.status` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | Остаток A |
| 61 | screens/recipe-shopping.vue:323 | `ha-expansion-panel` | `margin-block` | `16px` → `var(--ha-space-4, 16px)` | A · spacing-shopping |
| 62 | screens/recipe-shopping.vue:330 | `.row` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 63 | screens/recipe-shopping.vue:331 | `.row` | `margin-block` | `4px` → `var(--ha-space-1, 4px)` | A · spacing-shopping |
| 64 | screens/start-brew-form.vue:165 | `.instruments` | `margin` | `0 0 12px` → `0 0 var(--ha-space-3, 12px)` | B · составное значение |
| 65 | screens/start-brew-form.vue:171 | `legend` | `margin-block-end` | `4px` → `var(--ha-space-1, 4px)` | A · spacing-start |
| 66 | screens/start-brew-form.vue:176 | `ha-expansion-panel` | `margin-block-end` | `4px` → `var(--ha-space-1, 4px)` | A · spacing-start |
| 67 | screens/water-plan-details.vue:143 | `ha-expansion-panel` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | Остаток A |
| 68 | screens/water-profile-picker.vue:531 | `.picker, .custom, .cities, .special` | `gap` | `8px` → `var(--ha-space-2, 8px)` | B · CSSOM сериализует список селекторов иначе |
| 69 | screens/water-profile-picker.vue:541 | `.picker` | `margin-block` | `12px` → `var(--ha-space-3, 12px)` | A · water-tiles |
| 70 | screens/water-profile-picker.vue:550 | `.matrix` | `gap` | `4px` → `var(--ha-space-1, 4px)` | A · water-tiles |
| 71 | screens/water-profile-picker.vue:569 | `.target-heading` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 72 | screens/water-profile-picker.vue:583 | `.concentrations` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · water-editor |
| 73 | screens/water-profile-picker.vue:590 | `.tile` | `border-radius` | `8px` → `var(--ha-border-radius-md, 8px)` | A · water-tiles |
| 74 | screens/water-profile-picker.vue:593 | `.tile` | `padding` | `4px 6px` → `var(--ha-space-1, 4px) 6px` | B · составное значение |
| 75 | screens/water-profile-picker.vue:624 | `.cell` | `padding` | `4px` → `var(--ha-space-1, 4px)` | B · стороны переопределены .tile и calc() |
| 76 | screens/water-profile-picker.vue:625 | `.cell` | `padding-block-start` | `calc(var(--star-size) + 4px)` → `calc(var(--star-size) + var(--ha-space-1, 4px))` | B · вычисление |
| 77 | screens/water-profile-picker.vue:667 | `.special` | `margin-block-start` | `8px` → `var(--ha-space-2, 8px)` | Остаток A |
| 78 | screens/water-profile-picker.vue:671 | `.city` | `gap` | `8px` → `var(--ha-space-2, 8px)` | A · water-history |
| 79 | screens/water-profile-picker.vue:680 | `.thumbnail` | `border-radius` | `4px` → `var(--ha-border-radius-sm, 4px)` | A · water-history |
| 80 | screens/water-profile-picker.vue:690 | `.profile-summary` | `margin-block-start` | `8px` → `var(--ha-space-2, 8px)` | A · water-tiles |
| 81 | screens/water-profile-picker.vue:692 | `.profile-summary` | `padding-block-start` | `8px` → `var(--ha-space-2, 8px)` | A · water-tiles |
| 82 | screens/water-profile-picker.vue:709 | `.summary-description` | `margin-block` | `4px` → `var(--ha-space-1, 4px)` | A · water-tiles |
| 83 | screens/water-profile-picker.vue:716 | `dl` | `margin` | `4px 0` → `var(--ha-space-1, 4px) 0` | B · составное значение |
| 84 | screens/water-profile-picker.vue:719 | `dl` | `gap` | `4px 12px` → `var(--ha-space-1, 4px) var(--ha-space-3, 12px)` | B · составное значение |
| 85 | screens/water-profile-picker.vue:730 | `.reading, .actions` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 86 | screens/water-profile-picker.vue:739 | `.author, .author-preview` | `gap` | `4px` → `var(--ha-space-1, 4px)` | B · CSSOM сериализует список селекторов иначе |
| 87 | screens/water-profile-picker.vue:744 | `.author` | `padding-block-end` | `8px` → `var(--ha-space-2, 8px)` | A · water-editor |
| 88 | screens/water-profile-picker.vue:753 | `.save-reason` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
| 89 | screens/water-profile-picker.vue:760 | `.diagnosis` | `gap` | `4px 8px` → `var(--ha-space-1, 4px) var(--ha-space-2, 8px)` | B · составное значение |
