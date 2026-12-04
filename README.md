# ha-brewery

Интеграция Home Assistant для планирования партий и ведения журнала варки. [Дизайн и модели предметной области](docs/ha-brewery.md) · [Реестр технологических решений](docs/adr/technology.md#4-реестр-технологических-решений).

Диаграммы схем данных доступны на вкладке **Summary** запусков [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).

[Задачи разработки](docs/tasks/README.md)

## Разработка и проверка

Встроенные справочники хранятся в [data/](custom_components/brewery/data/). Коэффициенты солей рассчитаны для чистых веществ указанной формы. Интеграция поддерживает Home Assistant 2026.11.0 и новее. Для разработки нужны Node.js 26, npm 11 и [uv](https://docs.astral.sh/uv/) версии от 0.13.6 до 0.14 (исключая 0.14). uv управляет Python 3.14 (не ниже 3.14.2), виртуальным окружением и зависимостями проекта.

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

`just check` не меняет исходники. При запуске `just check build check-package` генерация Python-моделей выполняется один раз для всего графа. Каждый новый вызов `just build` заново генерирует модели и собирает карточку, очищая её каталог вывода.

### Карточка Lovelace

Исходники карточки на Vue 3 находятся в [frontend/](frontend/). `just build-frontend` собирает ES-модуль, CSS для Shadow DOM и отдельные модули локалей в `dist/card/`. HACS ZIP включает эти файлы.

Добавьте Brewery через «Устройства и службы». В режиме `storage` интеграция автоматически регистрирует ресурс Lovelace. Добавьте карточку на дашборд:

```yaml
type: custom:brewery-card
```

Нажмите «Обновить рецепты». Карточка запрашивает каталог через штатный WebSocket HA и показывает количество рецептов. Язык берётся из профиля HA. EN и RU загружаются отдельными модулями. Если ресурсы Lovelace управляются через YAML, добавьте URL `/brewery/frontend/brewery-card.js` в `lovelace.resources` с `type: module`.

### Качество Python-кода

Группа `dev` включает зависимости сборки и проверок качества и устанавливается через `just setup-backend` по `uv.lock`. `just check-backend` готовит модели, проверяет структуру интеграции, линтинг, форматирование, архитектурные границы и типы, запускает тесты unittest и проверяет контракты. Ruff проверяет код проекта, включая скрипты и тесты. Mypy в строгом режиме проверяет код интеграции с установленным Home Assistant 2026.11.0 и тесты типовых контрактов из `tests/typechecks`.

Предметный код размещайте в `custom_components/brewery/domain/`. Чистые функции пивоваренных расчётов размещайте в `domain/calculations/`. Import Linter запрещает домену импортировать Home Assistant и соседние модули интеграции. При добавлении модуля или пакета непосредственно в `domain/` укажите его место в списке `layers` в `pyproject.toml`. Модули внутри существующих слоёв и точки входа Home Assistant в корне интеграции, например `sensor.py`, добавляются без правки списка.

Зависимости разработки описаны в `pyproject.toml`. При их изменении обновите `uv.lock` командой `uv lock` и закоммитьте оба файла. Runtime-зависимостями интеграции по-прежнему управляет Home Assistant через `manifest.json`.

В корне `custom_components/brewery/` оставляйте Python-модули, которые Home Assistant загружает по имени. [Список для Home Assistant 2026.11.0](scripts/check_integration_layout.py) включает платформы сущностей и точки входа интеграции, например `sensor.py`, `config_flow.py` и `backup.py`. Адаптеры к API Home Assistant размещайте в `adapters/`, остальные модули — в пакетах по назначению. Сверяйте список с Home Assistant при повышении минимальной поддерживаемой версии.

## Обновление BeerJSON

Обе цепочки сборки читают схемы из [закреплённого снимка BeerJSON](custom_components/brewery/schemas/vendor/beerjson/UPSTREAM.md). Для обновления откройте отдельный PR. Замените каталог `json/` и файл `LICENSE` их оригиналами из выбранного upstream-коммита. Обновите версию и SHA в `UPSTREAM.md`. Проверьте diff контрактов, генерацию Python-моделей, типы карточки, тесты и содержимое HACS ZIP.

## Выпуск

Вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) и выберите ветку с актуальным workflow. GitHub Actions проверит исходники, соберёт и проверит `brewery.zip`, запустит Hassfest и сохранит ZIP как артефакт. Для публикации включите **Publish release** при запуске.

- Из `master` публикуется обычный релиз с версией из `custom_components/brewery/manifest.json`. Перед новым стабильным выпуском обновите эту версию.
- Из другой ветки публикуется предрелиз, например `v0.1.0-dev.123+ge3f01d2`. Суффикс содержит номер запуска и короткий SHA. Версия в манифесте внутри ZIP совпадает с тегом.

Тег привязан к SHA запуска. В GitHub Release прикрепляется тот же ZIP, который прошёл проверку.
