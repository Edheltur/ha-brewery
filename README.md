# ha-brewery

Интеграция Home Assistant для планирования партий и ведения журнала варки. [Дизайн и модели предметной области](docs/ha-brewery.md).

Диаграммы схем данных доступны на вкладке **Summary** каждого запуска [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).

## Разработка и проверка

Встроенные справочники хранятся в [data/](custom_components/brewery/data/). Коэффициенты солей рассчитаны для чистых веществ указанной формы. Для разработки нужны Node.js 26, npm 11 и [uv](https://docs.astral.sh/uv/) 0.13.6. uv управляет Python 3.14 (не ниже 3.14.2), виртуальным окружением и зависимостями проекта. Из корня репозитория:

```sh
uv sync --locked
npm ci --ignore-scripts
uv run --locked npm run build
uv run --locked python -m zipfile -e dist/brewery.zip dist/brewery
uv run --locked python scripts/validate_catalogs.py
uv run --locked python -m unittest discover -s tests
```

Проверка валидирует встроенные примеры, использует локальный реестр схем и сверяет редакцию BJCP, коды стилей, идентификаторы записей и порядок границ диапазонов.

### Качество Python-кода

Локально группа `dev` включает зависимости сборки и проверок качества. В CI устанавливаются только нужные группы (`build` или `quality`) из общего `uv.lock`:

```sh
uv run --locked ruff check .
uv run --locked ruff format --check .
uv run --locked lint-imports
uv run --locked mypy
```

Те же команды запускаются в CI **Python quality**. Ruff проверяет весь Python-код, включая скрипты и тесты. Существующие тесты используют unittest. Mypy в строгом режиме проверяет код интеграции с установленным Home Assistant 2026.11.0; утилиты сборки и проверки JSON пока не входят в область проверки типов.

Import Linter контролирует направление зависимостей: адаптеры → `domain` → `calculations`. Домен и расчёты не импортируют Home Assistant (включая косвенные импорты в пределах графа проекта), циклы между соседними пакетами запрещены. При добавлении нового модуля на верхнем уровне интеграции необходимо явно определить его слой в `pyproject.toml`. Эти границы не заменяют проверку чистоты функций и предметных инвариантов на ревью.

Зависимости разработки описаны в `pyproject.toml`. При их изменении обновите `uv.lock` командой `uv lock` и закоммитьте оба файла. Runtime-зависимостями интеграции по-прежнему управляет Home Assistant через `manifest.json`.

## Выпуск

Обновите версию в `custom_components/brewery/manifest.json` и вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) из `master`. Он публикует проверенный `brewery.zip` в GitHub Release с тегом `v<версия>`. В архив входят схемы и лицензия BeerJSON.
