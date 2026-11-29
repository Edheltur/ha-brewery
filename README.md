# ha-brewery

Интеграция Home Assistant для планирования партий и ведения журнала варки. [Дизайн и модели предметной области](docs/ha-brewery.md).

Диаграммы схем данных доступны на вкладке **Summary** каждого запуска [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).

## Разработка и проверка

Встроенные справочники хранятся в [data/](custom_components/brewery/data/). Коэффициенты солей рассчитаны для чистых веществ указанной формы. Для локальной проверки из корня репозитория с Node.js 26, npm 11 и Python 3.14 (не ниже 3.14.2, как требует Home Assistant) установите зависимости разработки и запустите тот же скрипт, который использует CI.

```sh
npm ci --ignore-scripts
npm run build
python -m zipfile -e dist/brewery.zip dist/brewery
python -m pip install -r requirements-dev.txt
python scripts/validate_catalogs.py
python -m unittest discover -s tests
```

Проверка валидирует встроенные примеры, использует локальный реестр схем и сверяет редакцию BJCP, коды стилей, идентификаторы записей и порядок границ диапазонов.

### Качество Python-кода

Для проверок качества используйте ту же версию Python 3.14. Зависимости проверки интеграции устанавливаются отдельно от минимального окружения сборки:

```sh
python3.14 -m venv .venv-quality
source .venv-quality/bin/activate
python -m pip install -r requirements-quality.txt
ruff check .
ruff format --check .
lint-imports
mypy
```

Те же команды запускаются в CI **Python quality**. Ruff проверяет весь Python-код, включая скрипты и тесты. Существующие тесты используют unittest. Mypy в строгом режиме проверяет код интеграции с установленным Home Assistant 2026.11.0; утилиты сборки и проверки JSON пока не входят в область проверки типов.

Import Linter контролирует направление зависимостей: адаптеры → `domain` → `calculations`. Домен и расчёты не импортируют Home Assistant (включая косвенные импорты в пределах графа проекта), циклы между соседними пакетами запрещены. При добавлении нового модуля на верхнем уровне интеграции необходимо явно определить его слой в `pyproject.toml`. Эти границы не заменяют проверку чистоты функций и предметных инвариантов на ревью.

## Выпуск

Обновите версию в `custom_components/brewery/manifest.json` и вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) из `master`. Он публикует проверенный `brewery.zip` в GitHub Release с тегом `v<версия>`. В архив входят схемы и лицензия BeerJSON.
