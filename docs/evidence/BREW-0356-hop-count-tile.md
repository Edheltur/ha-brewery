# BREW-0356 · Плитка «Хмель» в Chromium

Штатная плитка `hui-tile-card` из Home Assistant Frontend 20261028.4, Playwright 1.57.0 и Chromium 143.0.7499.0. Использованы YAML из руководств RU/EN и изолированный браузерный стенд. Стенд передаёт значения и локализованные строки через контекст HA. Чтение реального сенсора и смену состояний отдельно проверяет `test_hop_catalog_reload_discards_held_read_and_recovers_count`.

| Язык | 0 | 5 | Недоступность | Ширина плитки | Шрифт |
| --- | --- | --- | --- | ---: | ---: |
| EN | 0 packages | 5 packages | Unavailable | 296 px | 16 px |
| RU | 0 упак. | 5 упак. | Недоступно | 296 px | 16 px |

Viewport 320 × 640 px. В обоих языках клик мышью по центру текстовой области `ha-tile-info` (230 × 34 px) и по центру `ha-tile-icon` (48 × 48 px) открывал `/brewery/hops` из `/brewery/ingredients`.

Команда из корня репозитория после штатной установки зависимостей. Значения переменных указывают на установленные локально зависимости браузерного стенда.

```bash
BREW_HA_FRONTEND=/path/to/hass_frontend \
BREW_PLAYWRIGHT=/path/to/node_modules/playwright \
BREW_CHROMIUM=/path/to/chromium \
BREW_VISUAL_NODE_MODULES="$PWD/node_modules" \
node frontend/tests/visual/subjects/hop-count-tile.cjs "$(git rev-parse HEAD)"
```
