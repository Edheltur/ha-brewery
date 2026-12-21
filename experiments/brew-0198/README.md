# BREW-0198 · Исследовать и унифицировать outlined-оформление селекторов

Временный PoC от `bf6e1e3cc30c22cf6d2a5f380913e231f7b7bb32`. Замена применяется только при сборке с конфигом эксперимента, только к полю выбора ареометра. Обычная сборка использует текущий селектор. Данные и транспорт карточки остаются общими. В браузерном сценарии два варианта ареометра и задержанный ответ добавляются к снимкам через маршруты Playwright. Название первого прибора намеренно удлинено.

## Решение для владельца

1. **Оставить текущий filled-селектор.** Рекомендация. Сохраняются штатные очистка и выбор. Цена — визуальное отличие от outlined-полей.
2. **Вернуться к штатному outlined, когда HA предоставит поддерживаемый компонент.** Повторить минимальную версию, холодный вход, выбор и очистку, прежде чем менять продукт.
3. **Продолжить исследование `ha-control-select-menu`**, если согласована замена семантики или отдельная доступная команда очистки. Понадобятся валидация обязательности, восстановление фокуса после disabled и решение для длинных значений. У этого пути нет новой зависимости, но он требует дополнительного интерфейса и проверки доступности.

| Кандидат | Результат |
| --- | --- |
| HA без зависимости | В сценарном Chromium `wa-select` и `wa-option` отсутствуют при холодном входе, открытии варки, загрузке штатного `ha-control-select-menu` и перезагрузке. |
| HA fork `3.14.0-ha.2` | При HA первым повторно определяется `wa-icon`, импорт карточки останавливается. При карточке первой HA пытается повторно определить `wa-icon`, `wa-popup` и `wa-spinner`. Карточка сообщает, что HA не загрузил обязательный контрол. |
| Upstream `3.14.0` | При HA первым повторно определяется `wa-popup`. При карточке первой порядок повторных регистраций и отказ входа аналогичны fork. |
| `ha-control-select-menu` | Публичные CSS-переменные позволяют убрать заливку и задать высоту, отступы и радиус. Рамка на хосте. Сценарный WS проверил pending, отказ, сохранение чтения и явный повтор. Кнопка раскрывает меню, выбранное значение входит в доступное имя. Встроенной очистки нет, required не даёт нативной проверки поля. Длинное название в закрытом поле выводится с ellipsis. При disabled компонент заменяет всю ветку dropdown веткой с кнопкой, поэтому стабильность внутреннего триггера при pending не гарантируется. |
| `ha-dropdown` с outlined-кнопкой | Даёт тот же интерфейс кнопки и меню. Значение, обязательность, очистку и восстановление фокуса пришлось бы реализовать вокруг него. Отдельная сборка не оправдана при тех же ограничениях. |

Импорт только `dist/components/select/select.js` приносит вместе с `wa-option` компоненты `wa-icon`, `wa-popup`, `wa-spinner`, `wa-button`, `wa-tag`. Защита только регистрации `wa-select` и `wa-option` оставит конфликты транзитивных тегов. PoC не подменяет глобальный реестр и не вмешивается в Shadow DOM HA.

## Измерения сборки

Node 26.15.1, Vite 7.3.1, production minify. Gzip уровня 9 считается отдельно для каждого поставляемого JS/CSS и суммируется. Лицензионное уведомление учтено в списке пакета отдельно.

| Сборка | Весь JS/CSS, raw | Весь JS/CSS, gzip | Δ raw | Δ gzip |
| --- | ---: | ---: | ---: | ---: |
| baseline | 2 392 056 | 757 035 | 0 | 0 |
| menu | 2 393 661 | 757 357 | +1 605 | +322 |
| fork | 2 628 511 | 814 361 | +236 455 | +57 326 |
| upstream | 2 632 488 | 816 191 | +240 432 | +59 156 |

Оба варианта поставляют тот же набор из шести файлов по `scripts.build.card_files`, включая `THIRD-PARTY-LICENSES.md`. В нём появляются Web Awesome (MIT), Floating UI core/dom/utils (MIT), `composed-offset-position` (MIT), `@shoelace-style/localize` (MIT), `@lit/reactive-element`, `lit-element`, `lit-html` (BSD-3-Clause). Полный набор установленных транзитивных пакетов и версии в отдельном lockfile. Общая тема и общий entrypoint Web Awesome отсутствуют. Для всех четырёх вариантов штатные `scripts/build.py` и `scripts/check_package.py` проверили архив HACS, его состав, импорты и схемы. Размеры ZIP в байтах: baseline 1 353 786, menu 1 354 125, fork 1 412 197, upstream 1 414 311.

## Воспроизведение

Из корня репозитория после штатных `just setup` и `just generate`. Нужны Playwright, Chromium и ассеты Frontend `20261028.4`.

```sh
npm ci --prefix experiments/brew-0198
for variant in baseline menu fork upstream; do
  BREW_POC="$variant" npm exec --no -- vite build --logLevel warn \
    --config experiments/brew-0198/vite.config.ts
done
python experiments/brew-0198/sizes.py

PYTHONPATH=.:tests uv run --no-sync python \
  frontend/test-fixtures/action-menus/measurement-states.py /tmp/brew-0198-states.json

python frontend/test-fixtures/action-menus/serve.py /path/to/hass_frontend --numeric-rows
```

В другом терминале:

```sh
export BREW_PLAYWRIGHT=/path/to/playwright CHROMIUM=/path/to/chromium
export BREW_MEASUREMENT_STATES=/tmp/brew-0198-states.json
node experiments/brew-0198/registration.cjs
for variant in baseline menu fork upstream; do
  BREW_POC="$variant" node experiments/brew-0198/compare.cjs
done
BREW_POC=menu BREW_FULL_MATRIX=1 node experiments/brew-0198/compare.cjs
```

Для регистрации на локальном живом HA `BREW_HA_PYTHON=/path/to/venv/bin/python bash experiments/brew-0198/live.sh`. Этот стенд поднимает одноразовый HA на loopback без интеграции Brewery. `BREW_HA_LOOPBACK_ONLY=1` заменяет перечисление сетевых адаптеров в окружении, где netlink недоступен. WS мутаций Brewery проверяется в сценарии Chromium. Физический Android и актуальная стабильная HA сверх минимальной версии не проверялись.

## Chromium и живой HA

В сценарии Chromium 158.0.8127.0 / Playwright 1.66.1 обе сборки `baseline` и `menu` прошли 24 сочетания 320/360, RU/EN, обеих тем и размера 14/16/28 px. Граница прокрутки документа совпала с шириной окна во всех сочетаниях. При 320 px и 16 px контрольный селектор занял 56 px по высоте, outlined `ha-input` — 44 px, рамка `ha-control-select-menu` — 48 px. При 320 px и 28 px текст длинной модели в выбранном состоянии `menu` требует 1159 px при доступных 230 px, а доступное имя сохраняет модель целиком. Снимки показывают пустое и выбранное состояния.

В обеих сборках проверены клавиатурное открытие, стрелки, Escape, повторное открытие и выбор. Эти действия сами не посылают `execute`. Четыре сочетания EN/16 в каждой сборке проверили disabled на pending, отказ, сохранённый ввод `1.0500` и два одинаковых `execute` за отказ и явный повтор. Значения `hydrometer_instrument=hydrometer_sg_20c`, `hydrometer=1.05`, `hydrometer_temperature=20`. Снимки дерева доступности, геометрия и полный исходящий payload лежат в `evidence/*-matrix.json`. Изменение selected value и сохранение ввода проверены. Отдельная проверка стабильности идентичности узла и точного порядка всех Tab-стопов не завершена.

По адаптеру технологии `chiller_type` — одиночный выбор со значением `unspecified`, а `use_prechiller` — boolean. Переносимость на чиллер оценена по схеме, пречиллеру этот компонент не нужен. Браузерная проверка экрана технологии не выполнена.

На живом HA Core 2026.11.0 / Frontend 20261028.4 с локальным аутентифицированным WS штатная карточка смонтировалась в Lovelace без открытия редактора и после возврата. `wa-select` и `wa-option` отсутствовали при входе, на экране настроек и при возврате. `ha-control-select-menu` при этом был зарегистрирован уже при первом замере. Сервер интеграции Brewery в живом стенде не ставился, поэтому этот прогон подтверждает загрузку и регистрацию, а результаты команд относятся к сценарному WS. В журнале браузера два непрозрачных события `Object`, полные измерения регистрации сохранены отдельно.

Пройдены frontend lint, формат и обе проверки типов. Направленный Vitest `frontend/forms/brewery-form.test.ts` прошёл 10/10 тестов. Полный Vitest прошёл 570/570 тестов в 39 файлах с одним worker и `NODE_OPTIONS=--max-old-space-size=512`. Первые прогоны без ограничения heap завершались с SIGKILL.

Штатный генератор снимков через WS-адаптер в HA Core прошёл повторно на базе PoC. Направленная перепроверка `BREW_DIRECTED=1` на свежих снимках подтвердила очистку и повторный выбор в текущем селекторе без новых команд. При переходе на обязательную пробу конца кипа базовая сборка показывает группу radio, а кандидат сохраняет кнопку без отражения required в дереве доступности. Записи в `evidence/*-directed.json`.

| Состояние | Текущий селектор и outlined `ha-input` | `ha-control-select-menu` и outlined `ha-input` |
| --- | --- | --- |
| 320 px · EN · светлая · 16 px | [Пусто](evidence/baseline-en-320-light-16-empty.png) · [Выбрано](evidence/baseline-en-320-light-16-selected.png) | [Пусто](evidence/menu-en-320-light-16-empty.png) · [Выбрано](evidence/menu-en-320-light-16-selected.png) |
| 360 px · RU · тёмная · 28 px | [Пусто](evidence/baseline-ru-360-dark-28-empty.png) · [Выбрано](evidence/baseline-ru-360-dark-28-selected.png) | [Пусто](evidence/menu-ru-360-dark-28-empty.png) · [Выбрано](evidence/menu-ru-360-dark-28-selected.png) |
