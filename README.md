# ha-brewery

Интеграция Home Assistant для планирования партий и ведения журнала варки. [Дизайн и модели предметной области](docs/ha-brewery.md) · [Реестр технологических решений](docs/adr/technology.md#4-реестр-технологических-решений).

Диаграммы схем данных доступны на вкладке **Summary** запусков [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).

[UI/UX-дизайн](docs/design/README.md) · [Задачи разработки](docs/tasks/README.md)

## Лицензия

Собственные материалы проекта распространяются под [MIT-0](LICENSE). Лицензия не изменяет условия использования сторонних материалов, в том числе внешних справочников. См. [THIRD_PARTY.md](custom_components/brewery/THIRD_PARTY.md).

Карточка поставляет ApexCharts.js по [Open-Source Project Exception](https://apexcharts.com/legal/terms/). Условия использования ApexCharts определяет [лицензия Apex](https://apexcharts.com/license/).

## Разработка и проверка

Справочники — в [data/](custom_components/brewery/data/); коэффициенты солей для чистых веществ указанной формы. Поддерживается HA 2026.11.0+. Для разработки: Node.js 26, npm 11, [uv](https://docs.astral.sh/uv/) >=0.13.6 и <0.14 (управляет Python 3.14 >=3.14.2, окружением и зависимостями).

### Команды разработки

Установите **Just 1.59.0** отдельно от uv и npm. Скачайте архив для своей платформы из [релиза Just](https://github.com/casey/just/releases/tag/1.59.0), поместите бинарник в `PATH` и проверьте версию командой `just --version`. CI использует ту же версию.

```sh
just setup
just check
just build check-package
```

Запускайте команды из корня репозитория. `just --list` показывает назначение рецептов, `just --dry-run check build check-package` выводит команды общего графа.

| Рецепт | Назначение |
| --- | --- |
| `setup-backend`, `check-backend` | Подготовка и проверки Python без Node.js. |
| `setup-frontend`, `check-frontend`, `build-frontend` | Подготовка, проверки и сборка карточки без Python. |
| `generate` | Генерация Python-моделей из схем проекта и закреплённого BeerJSON. Модели TypeScript генерируются виртуально. |
| `format` | Применение форматирования Python и frontend. |
| `lint`, `typecheck`, `test` | Отдельный запуск линтинга, проверок типов или тестов. |
| `contracts` | Проверка схем, ссылок, примеров, справочников и локализации EN/RU. Входит в `check` и `test`. |
| `build` | Сборка `dist/brewery.zip` со свежими Python-моделями и карточкой. |
| `check-package` | Проверка состава существующего ZIP и импортов из него в отдельном процессе. |
| `diagrams` | Вывод диаграмм схем в Markdown. |

`just check` не меняет исходники. В общем графе `just check build check-package` Python-модели генерируются один раз; каждый новый `just build` заново генерирует модели и собирает карточку с очисткой каталога вывода. Подробнее — [T16](docs/adr/T16-build-orchestration.md).

### Карточка Lovelace

Исходники карточки на Vue 3 находятся в [frontend/](frontend/). `just build-frontend` собирает ES-модуль, CSS для Shadow DOM и отдельные модули локалей в `dist/card/`. HACS ZIP включает эти файлы.

Добавьте Brewery через «Устройства и службы». В режиме `storage` интеграция автоматически регистрирует ресурс Lovelace. В редакторе дашборда нажмите «Добавить карточку» и выберите **Brewery**. При настройке дашборда через YAML укажите:

```yaml
type: custom:brewery-card
```

Для самостоятельной оперативной карточки выберите **Brewery — Current brew** или укажите:

```yaml
type: custom:brewery-current-brew-card
```

Карточка текущей варки открывает единственную активную варку, предлагает выбор из нескольких или показывает пустое состояние. После завершения остаётся отчёт; при явном возврате доступен список даже одной активной варки. Оба типа карточек используют один ресурс, каталог самодостаточен. Список обновляется по WebSocket при старте, завершении и отмене; подписка на экране выбора восстанавливается после reconnect, без опроса. Навигация — [UX § 4](docs/design/README.md#4-информационная-архитектура) и [T15](docs/adr/T15_01-frontend.md).

Чтобы системная кнопка «Назад» проходила по экранам Brewery, добавьте `navigation_history: true` в YAML-конфигурацию карточки. Используйте настройку в отдельном представлении с одной карточкой Brewery. По умолчанию она выключена.

Карточка загружает каталог при открытии. Чтобы добавить рецепт, нажмите «Импортировать BeerJSON», выберите файл, затем рецепт и подтвердите импорт. Импорт доступен администратору HA. Нажмите на рецепт в каталоге, чтобы посмотреть ингредиенты и их количества. Язык берётся из профиля HA. EN и RU загружаются отдельными модулями.

В режиме хранения Lovelace Brewery обновляет URL ресурса при смене версии интеграции. Если ресурсы Lovelace управляются через YAML, укажите в `lovelace.resources` URL `/brewery/frontend/brewery-card.js?v=0.1.0` с `type: module`. Подставьте установленную версию и обновляйте `v` вручную после каждого обновления интеграции. Знак `+` в версии указывайте как `%2B`.

### Качество Python-кода

`just setup-backend` устанавливает группу `dev` (сборка и качество) по `uv.lock`; `just check-backend` генерирует модели и проверяет структуру, линтинг и форматирование Ruff (включая скрипты и тесты), Import Linter, mypy strict (HA 2026.11.0 и `tests/typechecks`), unittest и контракты.

Доменный код — `custom_components/brewery/domain/`, расчёты — `domain/calculations/`. Import Linter и правила списка `layers` — [ADR § 3.1](docs/adr/technology.md#31-границы-и-зависимости).

Изменяя dev-зависимости, выполните `uv lock` и закоммитьте `pyproject.toml` и `uv.lock`. Runtime-зависимости — `manifest.json` (управляет HA).

В корне `custom_components/brewery/` оставляйте Python-модули, которые Home Assistant загружает по имени. [Список для Home Assistant 2026.11.0](scripts/check_integration_layout.py) включает платформы сущностей и точки входа интеграции, например `sensor.py`, `config_flow.py` и `backup.py`. Адаптеры к API Home Assistant размещайте в `adapters/`, остальные модули — в пакетах по назначению. Сверяйте список с Home Assistant при повышении минимальной поддерживаемой версии.

## Обновление BeerJSON

Обе цепочки сборки читают схемы из [закреплённого снимка BeerJSON](custom_components/brewery/schemas/vendor/beerjson/UPSTREAM.md). Для обновления откройте отдельный PR. Замените каталог `json/` и файл `LICENSE` их оригиналами из выбранного upstream-коммита. Обновите версию и SHA в `UPSTREAM.md`. Проверьте diff контрактов, генерацию Python-моделей, типы карточки, тесты и содержимое HACS ZIP.

## Выпуск

Вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) и выберите ветку с актуальным workflow. GitHub Actions проверит исходники, соберёт и проверит `brewery.zip`, запустит Hassfest и сохранит ZIP как артефакт. Для публикации включите **Publish release** при запуске.

- Из `master` публикуется обычный релиз с версией из `custom_components/brewery/manifest.json`. Перед новым стабильным выпуском обновите эту версию.
- Из другой ветки публикуется предрелиз, например `v0.1.0-dev.123+ge3f01d2`. Суффикс содержит номер запуска и короткий SHA. Версия в манифесте внутри ZIP совпадает с тегом.

Тег привязан к SHA запуска. В GitHub Release прикрепляется тот же ZIP, который прошёл проверку.
