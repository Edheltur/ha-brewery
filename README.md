# ha-brewery

Интеграция Home Assistant для планирования партий и ведения журнала варки. [Дизайн и модели предметной области](docs/ha-brewery.md) · [Реестр технологических решений](docs/adr/technology.md#4-реестр-технологических-решений).

Диаграммы схем данных доступны на вкладке **Summary** каждого запуска [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).

[Задачи разработки](docs/tasks/README.md)

## Разработка и проверка

Встроенные справочники хранятся в [data/](custom_components/brewery/data/). Коэффициенты солей рассчитаны для чистых веществ указанной формы. Интеграция поддерживает Home Assistant 2026.11.0 и новее. Для разработки нужны Node.js 26, npm 11 и [uv](https://docs.astral.sh/uv/) версии от 0.13.6 до 0.14 (исключая 0.14). uv управляет Python 3.14 (не ниже 3.14.2), виртуальным окружением и зависимостями проекта.

### Проверка схем и исходников

Из корня репозитория с Python и uv:

```sh
uv sync --locked
uv run --locked python scripts/generate_models.py
uv run --locked python scripts/validate_catalogs.py
uv run --locked python -m unittest discover -s tests
```

Проверка контрактов читает схемы и справочники из исходников, сверяет локализацию EN/RU, примеры, ссылки между схемами и согласованность каталогов.

### Сборка HACS

После `uv sync --locked` выполните из корня репозитория:

```sh
npm ci --ignore-scripts
uv run --locked python scripts/generate_models.py
npm run build:card
uv run --locked python scripts/build.py
uv run --locked python scripts/check_package.py
```

Генератор заново создаёт модели из схем проекта и закреплённого BeerJSON. Vite очищает каталог вывода карточки перед сборкой. Упаковщик берёт подготовленные файлы и создаёт `dist/brewery.zip`. Проверка ZIP сверяет состав с исходниками и манифестом в `dist/card/.vite/`, затем проверяет импорт моделей и загрузку рецепта в отдельном процессе. Манифест используется при сборке и проверке.

### Карточка Lovelace

Исходники карточки на Vue 3 находятся в [frontend/](frontend/). После установки зависимостей `npm run build:card` собирает ES-модуль, CSS для Shadow DOM и отдельные модули локалей в `dist/card/`. Команда `npm run check:card` проверяет типы SFC, линтинг, форматирование и тесты. Упаковка HACS включает эти файлы в ZIP.

Добавьте Brewery через «Устройства и службы». В режиме `storage` интеграция автоматически регистрирует ресурс Lovelace. Добавьте карточку на дашборд:

```yaml
type: custom:brewery-card
```

Нажмите «Обновить рецепты». Карточка запрашивает каталог через штатный WebSocket HA и показывает количество рецептов. Язык берётся из профиля HA. EN и RU загружаются отдельными модулями. Если ресурсы Lovelace управляются через YAML, добавьте URL `/brewery/frontend/brewery-card.js` в `lovelace.resources` с `type: module`.

### Качество Python-кода

Локально группа `dev` включает зависимости сборки и проверок качества. CI использует тот же `uv.lock`. Сгенерируйте модели перед запуском проверок. Генерации и проверкам Python достаточно Python и uv. Для `npm run check:card` и `npm run build:card` достаточно Node.js и npm. Повторите генерацию после изменений схем. Локальный каталог моделей игнорируется Git.

```sh
uv run --locked python scripts/generate_models.py
uv run --locked python scripts/check_integration_layout.py
uv run --locked ruff check .
uv run --locked ruff format --check .
uv run --locked lint-imports
uv run --locked mypy
```

Те же команды запускаются в CI **Python quality**. Ruff проверяет код проекта, включая скрипты и тесты, а генератор проверяет и форматирует свой вывод. Существующие тесты используют unittest. Mypy в строгом режиме проверяет код интеграции с установленным Home Assistant 2026.11.0 и тесты типовых контрактов из `tests/typechecks`; утилиты сборки и проверки JSON пока не входят в область проверки типов.

Предметный код размещайте в `custom_components/brewery/domain/`. Чистые функции пивоваренных расчётов размещайте в `domain/calculations/`. Import Linter запрещает домену импортировать Home Assistant и соседние модули интеграции. При добавлении модуля или пакета непосредственно в `domain/` укажите его место в списке `layers` в `pyproject.toml`. Модули внутри существующих слоёв и точки входа Home Assistant в корне интеграции, например `sensor.py`, добавляются без правки списка.

Зависимости разработки описаны в `pyproject.toml`. При их изменении обновите `uv.lock` командой `uv lock` и закоммитьте оба файла. Runtime-зависимостями интеграции по-прежнему управляет Home Assistant через `manifest.json`.

В корне `custom_components/brewery/` оставляйте Python-модули, которые Home Assistant загружает по имени. [Список для Home Assistant 2026.11.0](scripts/check_integration_layout.py) включает платформы сущностей и точки входа интеграции, например `sensor.py`, `config_flow.py` и `backup.py`. Адаптеры к API Home Assistant размещайте в `adapters/`, остальные модули — в пакетах по назначению. Сверяйте список с Home Assistant при повышении минимальной поддерживаемой версии.

## Обновление BeerJSON

Обе цепочки сборки читают схемы из [закреплённого снимка BeerJSON](custom_components/brewery/schemas/vendor/beerjson/UPSTREAM.md). Для обновления откройте отдельный PR. Замените каталог `json/` и файл `LICENSE` их оригиналами из выбранного upstream-коммита. Обновите версию и SHA в `UPSTREAM.md`. Проверьте diff контрактов, генерацию Python-моделей, типы карточки, тесты и содержимое HACS ZIP.

## Выпуск

Обновите версию в `custom_components/brewery/manifest.json` и вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) из `master`. Он публикует проверенный `brewery.zip` в GitHub Release с тегом `v<версия>`. В архив входят схемы и лицензия BeerJSON.
