# Разработка ha-brewery

[Описание продукта и установка](README.ru.md) · [Сопровождение и выпуск](docs/release.md) · [Регламент работы](AGENTS.md).

## Карта репозитория

- [custom_components/brewery/](custom_components/brewery/) — интеграция HA, доменная модель, адаптеры, схемы и справочники.
- [frontend/](frontend/) — карточки Lovelace на Vue 3 и TypeScript.
- [scripts/](scripts/) — генерация, проверки контрактов и упаковка.
- [tests/](tests/) и [frontend/tests/](frontend/tests/) — тесты.
- [justfile](justfile) — единый интерфейс локальной разработки и CI; [.github/workflows/](.github/workflows/) — автоматизация.
- [docs/](docs/) — функциональная спецификация, технические требования, архитектурные решения, дизайн и задачи.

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

Для нескольких доверенных checkout одного пользователя на одном томе используйте
`just setup-shared /путь/к/общему/кэшу-uv` вместо `just setup` с одинаковым
абсолютным путём вне checkout. В общем Work с доступным для записи томом
`/workspace` договорённость проекта — `just setup-shared /workspace/.ha-brewery-uv`.
Путь задаётся явно. На другом томе выберите свой каталог или используйте обычный
`just setup`, как в CI. Для одного backend эквивалентен
`UV_CACHE_DIR=/workspace/.ha-brewery-uv UV_LINK_MODE=hardlink just setup-backend`.
Не редактируйте установленные файлы на месте. Для уже заполненной копиями
`.venv` обычный sync не перелинкует неизменённые пакеты. Используйте режим со
следующего нового окружения. [Замеры, ограничения и обслуживание](docs/inodes/README.md#maintenance).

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

`just check` не меняет исходники. В общем графе `just check build check-package` Python-модели генерируются один раз; каждый новый `just build` заново генерирует модели и собирает карточку с очисткой каталога вывода. Для воспроизведения CI используйте `just ci`. Подробнее — [T16](docs/adr/T16-build-orchestration.md).

`just setup` параллельно готовит окружения Python и Node.js. `just ci` запускает backend и frontend со сборкой карточки параллельно (до трёх воркеров Vitest), затем упаковывает и проверяет ZIP. После проверки типов Python тесты unittest и проверка каталогов идут параллельно. В журнале CI перед результатом unittest указано имя модуля. В CI mypy запускается всегда. Для его инкрементального кэша совместимость определяется ОС, архитектурой, версией Python из проекта, uv.lock и pyproject.toml.

`just test-backend-parallel` распределяет модули unittest между процессами (до трёх по числу доступных CPU). Вложенные пакеты входят в общий discovery. Состав и порядок внутри модуля должны совпадать при отдельной загрузке. Тесты не должны зависеть от порядка запуска разных модулей. Для последовательной диагностики сохранены `just test-backend` и `just check`.

При открытии или обновлении PR и при push в `master` **Build brewery** и **Hassfest** пропускаются, если весь diff состоит из файлов корневого каталога `docs/` любого типа (включая SVG-макеты) и/или файлов `.md` в любых каталогах. Любой файл вне `docs/`, кроме `.md`, сохраняет запуск обеих проверок; отдельный коммит документации в PR с изменениями кода не отменяет их. При новом запуске Build, Hassfest или Chromium для того же PR GitHub отменяет предыдущий прогон этого же workflow. Прогоны на `master`, ручные запуски и проверки при выпуске друг друга не отменяют.

<a name="ui-gallery"></a>

### Автономный браузерный стенд

После `just setup` выполните `just build-preview` и `just serve-preview`.
Для галереи откройте [локальный каталог состояний](http://127.0.0.1:4182/ha-brewery/preview/gallery/).
Для существующих сравнений откройте [стенд](http://127.0.0.1:4182/ha-brewery/preview/?batchNavigation)
или [сценарий измерений](http://127.0.0.1:4182/ha-brewery/preview/?brew&measurements&measurementStage=boil).
`just serve-preview 4183` меняет порт. Сборка заменяет предыдущую копию в
`dist/preview/ha-brewery/preview/` после подготовки ресурсов. Любой обычный
HTTP-сервер может раздавать `dist/preview/` как корень сайта. При просмотре
используются локальные сценарные данные и настоящий UI карточки и HA.

Версия Home Assistant Frontend общая со сравнением Chromium и закреплена в
[ha-frontend.txt](frontend/tests/fixtures/action-menus/ha-frontend.txt).
При смене пина проверьте ID фабрик, динамические импорты, URL ресурсов и
прохождение локального и статического стендов. Пересчитайте список файлов
предзагрузки командой `python frontend/tests/fixtures/action-menus/serve.py /path/to/hass_frontend --print-ha-graph`
и сохраните результат в `ha-chunks.json` рядом с `serve.py`. Статическая сборка
и Chromium CI проверяют список по установленному пакету. Команды Chromium и методика
замеров приведены в [BREW-0362](docs/tasks/BREW-0362.md).

Реестр галереи находится в [gallery/scenes.js](frontend/tests/fixtures/action-menus/gallery/scenes.js).
Сохраняйте ID опубликованных сценариев. Для нового состояния добавьте названия RU/EN,
переиспользуйте общую фикстуру и задайте начальный стек карточки. Если нужна открытая
форма, подготовьте её в `gallery/setup.js` после загрузки родительского экрана.
Для проверки добавьте признак ожидаемого production DOM в `frontend/tests/visual/gallery.cjs`.
Профили языка, темы и viewport остаются общими.

После `just build-preview` выполните `bash frontend/tests/visual/gallery-check.sh`
с `BREW_PLAYWRIGHT` и `BREW_CHROMIUM` из [инструкции Chromium](frontend/tests/visual/README.md).
Команда поднимает две локальные раздачи на 48184 и 48185, проверяет сценарии
и сохраняет smoke и бюджет передачи в `dist/gallery-evidence/`. Ту же команду
запускает workflow UI gallery. Для переключения и сброса создаётся новое превью
с собственным состоянием. Настройки из ссылки содержат только ID и профиль.

### Карточка Lovelace

Исходники карточки на Vue 3 находятся в [frontend/](frontend/). `just build-frontend` собирает ES-модуль, CSS для Shadow DOM и отдельные модули локалей в `dist/card/`. HACS ZIP включает эти файлы.

Настройка карточек для пользователя — в [руководстве](docs/user/ru/installation.md#cards). Технические контракты — в [T15](docs/adr/T15_01-frontend.md).

### Качество Python-кода

`just setup-backend` устанавливает группу `dev` (сборка и качество) по `uv.lock`; `just check-backend` генерирует модели и проверяет структуру, линтинг и форматирование Ruff (включая скрипты и тесты), Import Linter, mypy strict (HA 2026.11.0 и `tests/typechecks`), unittest и контракты.

Доменный код — `custom_components/brewery/domain/`, расчёты — `domain/calculations/`. Import Linter и правила списка `layers` — [ADR § 3.1](docs/adr/technology.md#31-границы-и-зависимости).

Изменяя dev-зависимости, выполните `uv lock` и закоммитьте `pyproject.toml` и `uv.lock`. Runtime-зависимости — `manifest.json` (управляет HA).

В корне `custom_components/brewery/` оставляйте Python-модули, которые Home Assistant загружает по имени. [Список для Home Assistant 2026.11.0](scripts/check_integration_layout.py) включает платформы сущностей и точки входа интеграции, например `sensor.py`, `config_flow.py` и `backup.py`. Адаптеры к API Home Assistant размещайте в `adapters/`, остальные модули — в пакетах по назначению. Сверяйте список с Home Assistant при повышении минимальной поддерживаемой версии.

## Пользовательская документация

[README.ru.md](README.ru.md) и [README.md](README.md) знакомят с продуктом. Подробные инструкции пишите в [docs/user/ru/](docs/user/ru/README.md) и переводите в [docs/user/en/](docs/user/en/README.md) под теми же именами. Сверяйте подписи с локалями карточки. Правило для PR и ревью — [AGENTS.md § 3](AGENTS.md#3-реализация-и-проверки).

Используйте относительные ссылки на конкретные файлы, включая `README.md` в оглавлениях. Так GitHub и Marketplace сохраняют контекст версии. Для переходов к разделам задавайте одинаковые `<a name="…"></a>` в обеих главах. Сохраняйте старые адреса в [указателе](docs/user-guide.md). Общие примеры YAML и BeerJSON размещайте один раз в [docs/user/examples/](docs/user/examples/).

Скриншоты храните парами в `docs/user/assets/ru/` и `docs/user/assets/en/` под одинаковыми именами. Повторяйте демонстрационные данные, состояние интерфейса, размеры экрана и тему. Для общих иллюстраций используйте `docs/user/assets/shared/`. Предпочтительны WebP для снимков и SVG для схем. Локализуйте alt-текст, исключите персональные данные. Создавайте каталоги по мере появления файлов. Руководство, примеры и иллюстрации остаются вне `brewery.zip`.

## Документация проекта

- [Предметная область и границы поддержки](docs/ha-brewery.md).
- [Технические требования](docs/technical-requirements.md) и [DDD](docs/pragmatic-ddd.md).
- [Реестр технологических решений](docs/adr/technology.md#4-реестр-технологических-решений).
- [UI/UX-дизайн](docs/design/README.md) и [визуальные проверки](frontend/tests/visual/README.md).
- [Метрология](docs/metrology.md), [водоподготовка](docs/water-treatment.md), [профили воды](docs/water-profiles.md), [охмеление](docs/hops/README.md), [источники](docs/references.md).
- Диаграммы схем данных — на вкладке **Summary** запусков [Build brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/validate-catalogs.yml).
- [Задачи разработки](docs/tasks/). Правила работы с активным реестром и архивом — в [AGENTS.md § 1](AGENTS.md#1-источники-требований).

Обновление BeerJSON, зависимости и публикация релиза — [сопровождение и выпуск](docs/release.md).
