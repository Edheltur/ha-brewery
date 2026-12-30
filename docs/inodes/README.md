# BREW-0367 · Цена независимого checkout

Work, 30.12.2026, a8118976218c959ff2b130397d9b96f25174431c, Linux x64.
Just 1.59.0, Node 26.15.1, npm 11.21.3, Python 3.14.11, uv 0.13.15 (CI 0.13.6), HA 2026.11.0.
В начале /workspace на ext4 имел около 5 GiB и 367 тыс. свободных inode.
Домашний каталог с обычным кэшем uv — tmpfs. В опыте приватный каталог там же.
npm cache вынесен на ext4 одинаково в обеих сериях. Кэши включены в итог независимо от ФС.
Установленные заранее интерпретаторы, менеджеры, браузер, логи и исходный репозиторий вне выборки.

## Повторение

Из корня с этим PR, в новом каталоге на исследуемом томе. Linux, Bash.
Сохранить блок Python ниже в count.py рядом с B. Для холодного замера брать пустые кэши.
Для времени каждого установщика использовать отдельную копию A с теми же переменными,
дважды выполнить каждый рецепт до B/C. Измеряется wall clock одного запуска
под меняющейся нагрузкой, включая сеть, без очистки системного page cache.

~~~sh
src=$PWD
lab=$(mktemp -d "$PWD/../lab.XXXXXXXX")
cd "$lab"
export npm_config_cache=$lab/npmcache
export UV_CACHE_DIR=$(mktemp -d "$HOME/uv.XXXXXXXX")
df -i . "$UV_CACHE_DIR"
df -hT . "$UV_CACHE_DIR"
for d in A B C D E; do
  git clone --no-local "$src" "$d"
  git -C "$d" checkout --detach a8118976218c959ff2b130397d9b96f25174431c
done
(cd A && { time just setup-backend; time just setup-backend; time just setup-frontend; time just setup-frontend; })
(cd B && time just setup)
(cd C && just setup)
python count.py "$UV_CACHE_DIR" npmcache B C
python count.py B/.venv B/node_modules B
~~~

Счётчик для неподвижных деревьев обычных файлов, каталогов и ссылок.
Каждый путь отражён в первых категориях, включая корень. multi — подмножество обычных файлов
с nlink > 1. В added объект относится к первому встретившему его аргументу.
При вложенных аргументах складывать только added. Блоки по stat, без оценки служебных структур ФС.

~~~python
import os
import stat
import sys

seen = set()


def walk(p):
    yield p
    if os.path.isdir(p) and not os.path.islink(p):
        for d, dirs, files in os.walk(p):
            for name in dirs + files:
                yield os.path.join(d, name)


print(
    "path dirs symlinks regular multi_link_regular added_unique added_bytes cumulative_unique cumulative_bytes"
)
total = 0
for p in sys.argv[1:]:
    counts = [0] * 4
    start = len(seen)
    size = 0
    for name in walk(p):
        s = os.lstat(name)
        idx = 0 if stat.S_ISDIR(s.st_mode) else 1 if stat.S_ISLNK(s.st_mode) else 2
        counts[idx] += 1
        counts[3] += idx == 2 and s.st_nlink > 1
        key = s.st_dev, s.st_ino
        if key not in seen:
            seen.add(key)
            size += 512 * s.st_blocks
    total += size
    print(p, *counts, len(seen) - start, size, len(seen), total, flush=True)
~~~

## Исходные показания

~~~text
path dirs symlinks regular multi_link_regular added_unique added_bytes cumulative_unique cumulative_bytes
/home/agent/inode-012891fc82fc 5028 145 69140 0 74313 809938944 74313 809938944
npmcache 388 0 221 0 609 94003200 74922 903942144
B 5672 23 78090 0 83785 1046929408 158707 1950871552
C 5672 23 78090 0 83785 1046933504 242492 2997805056
B/.venv 4649 4 68758 0 73411 821469184 148327 1725370368
B/node_modules 910 19 8143 0 9072 204636160 157399 1930006528
B 5672 23 78090 0 1302 20824064 158701 1950830592
~~~

Последние три строки — отдельный обход B. uv выдал Failed to hardlink files; falling back to full copy. B с прогретыми кэшами — 19,890 с.

## 1. mypy — GO для текущего SQLite

В 2.4.1 options.py задаёт sqlite_cache = True, на диске cache.0.db … cache.15.db.
Дополнительный параметр в pyproject.toml и изменение actions/cache не нужны.
В обоих режимах проверены 161 исходный файл без ошибок, инкрементальность сохранена.

~~~sh
(cd A && just generate && for i in 1 2; do time .venv/bin/mypy; done &&
 for i in 1 2; do time .venv/bin/mypy --no-sqlite-cache --cache-dir=../filecache; done)
python count.py filecache A/.mypy_cache
~~~

~~~text
# cache dirs symlinks files multi added bytes total total_bytes
filecache 297 0 6615 0 6912 62210048 6912 62210048
A/.mypy_cache 2 0 18 0 20 43569152 6932 105779200
# cold/warm wall seconds
SQLite 46.776 0.820
files  69.832 11.076
~~~

Снимки после завершения процессов. Временные WAL и SHM в пике не учитываются.
После генерации в A дополнительно .ruff_cache 6 inode / 24 576 байт,
.venv вырос до 73 845 inode / 834 076 672 байт с учётом локального байткода.

## 2. pnpm 10.34.10 — NO-GO

В одноразовых P и Q с той же базой (pnpm установлен отдельно).
Для первого опыта сохранить package-lock.json на время импорта.

~~~sh
printf 'packages:\n  - frontend/libs/*\n' >pnpm-workspace.yaml
printf 'store-dir=%s/store\npackage-import-method=hardlink\nignore-scripts=true\n' "$lab" >.npmrc
time pnpm import
time pnpm install --frozen-lockfile
pnpm exec tsc --runExternalCode --noEmit -p frontend/tsconfig.json
pnpm exec vite build --config frontend/vite.config.ts
~~~

Импорт 38,694 с, установка 21,628 с. TS2307 nanostores и models.jsonschema,
Vite не разрешил @ha-brewery/navigation. В чистых P/Q с тем же lock и дополнительным
node-linker=hoisted две параллельные установки из прогретого store 2,191/2,405 с,
повторные 43,177/43,285 с (загрузки чужих платформ Rollup, ECONNRESET).
Lint не нашёл @ha-brewery/ha-css. Статистика этого варианта:

~~~text
path dirs symlinks regular multi_link_regular added_unique added_bytes cumulative_unique cumulative_bytes
store 517 2 8378 7893 8897 1084432384 8897 1084432384
P/node_modules 909 14 8145 8135 933 4042752 9830 1088475136
Q/node_modules 909 14 8145 8135 933 4042752 10763 1092517888
~~~

Исправляемая часть: вернуть isolated и явно добавить в корневые devDependencies
все пять @ha-brewery/* из frontend/libs со значением workspace:*, nanostores 1.5.5 и
intl-messageformat 12.2.1 из того же графа. Затем:

~~~sh
pnpm install --offline --lockfile-only --no-frozen-lockfile
pnpm install --offline --frozen-lockfile
just _ci-frontend
pnpm exec vite build --config frontend/vite.config.ts
# В соседней копии с тем же store и исправленными manifests
pnpm add -Dw nanostores@1.5.4 --ignore-scripts
node -p "require('./node_modules/nanostores/package.json').version"
~~~

В Q 1.5.4, P сохранил 1.5.5. Vue index.js в P, Q и store имеет
65040:1203841, nlink 3 (проверка stat и find store -samefile P/node_modules/vue/index.js).
Скрипты установки отключены как в npm ci. Изменение общего файла на месте испортит все ссылки.
После удаления Q создан чистый QQ с тем же исправленным lock. В store остались файлы
других экспериментов, его размер не характеризует чистый isolated. Обход после тестов P:

~~~text
path dirs symlinks regular multi_link_regular added_unique added_bytes cumulative_unique cumulative_bytes
store 517 3 8383 7893 8903 1084456960 8903 1084456960
P/node_modules 1205 246 8173 8135 1489 5681152 10392 1090138112
P/frontend/libs/document-mapper/node_modules 2 2 1 0 5 20480 10397 1090158592
P/frontend/libs/ha-css/node_modules 1 2 0 0 3 12288 10400 1090170880
P/frontend/libs/localization/node_modules 1 2 0 0 3 12288 10403 1090183168
P/frontend/libs/navigation/node_modules 1 1 0 0 2 8192 10405 1090191360
QQ/node_modules 1201 246 8172 8135 1484 5660672 11889 1095852032
QQ/frontend/libs/document-mapper/node_modules 2 2 1 0 5 20480 11894 1095872512
QQ/frontend/libs/ha-css/node_modules 1 2 0 0 3 12288 11897 1095884800
QQ/frontend/libs/localization/node_modules 1 2 0 0 3 12288 11900 1095897088
QQ/frontend/libs/navigation/node_modules 1 1 0 0 2 8192 11902 1095905280
~~~

Итого QQ добавляет 1497 inode. Штатные команды (npm exec для локальных бинарников)
прошли lint и оба tsc. Vitest при конкуренции с just ci: 914/916,
brew-report «restores report focus…» (null), batch-water-dirty «compares automatic water previews…» (7 вместо 8).
Повтор каждого файла через pnpm exec vitest run --config frontend/vite.config.ts с путём файла
47/47 и 3/3. Причинность по менеджеру не установлена. Vite напрямую за 11,80 с,
diff -qr dist/card с npm пуст, включая лицензии. Playwright 1.57.0 с отдельным
@sparticuz/chromium 143.0.4 (системный executable отсутствовал, CDN вернул 403):
python -m http.server 8898 --bind 127.0.0.1 --directory dist/card,
открыть корень, выполнить await import('/brewery-card.js') и проверить
customElements.get('brewery-card'). Карточка зарегистрирована, pageerror пуст и в P, и в D.
Это smoke без HA, визуальные сравнения ревизий не выполнялись.

**Решающий критерий — время холодной установки в Work.** Исправленный isolated, пустой store,
frozen 28,488 с, повтор 2,785 с. Контрольные пары на пустых локальных кэшах
(новое имя store и cache каждый раз, чистые деревья зависимостей):

~~~sh
time pnpm i --frozen-lockfile --store-dir "$lab/trial$i" --fetch-retries=1
# в исходном A
time npm ci --ignore-scripts --cache "$lab/npm$i"
~~~

| Серия, wall с | pnpm | npm |
|---|---:|---:|
| 1 | 36,028 | 17,692 |
| 3 | 20,942 | 19,598 |

Серию 2 исключил: преждевременно убрал собственный node_modules R во время установки
(ENOENT), поэтому полностью повторил пару в серии 3. Сеть нестабильна, pnpm
повторял запросы после ECONNRESET. Разница +104% и +7% не доказывает постоянную
регрессию самого pnpm, но не подтверждает требуемую стабильность холодного старта.
При 9072 inode npm экономия второго дерева до 7575 не оправдывает этот риск сейчас.
При повторном исследовании нужны одинаковые условия сети и полный зелёный прогон.
Миграция также потребовала бы заменить cache: npm в обоих workflow, установить
закреплённый менеджер до восстановления кэша, согласовать T16, justfile и сравнение
старых npm-ревизий в visual/ci.sh и visual-tools (сейчас проверяется package-lock.json).
GitHub Actions с pnpm не запускались. Экспериментальные манифесты не поставляются.

[npm linked](https://docs.npmjs.com/cli/v11/commands/npm-ci/) размещает .store в
node_modules конкретного checkout, междеревного разделения этим не обеспечивает.
[Yarn PnP](https://yarnpkg.com/features/pnp) убирает дерево, но требует loader и проверки
прямых путей node_modules в tsconfig и visual-tools. Для обеих альтернатив оценка
архитектурная, преимущества для проекта не измерены.

## 3. uv — GO на общем томе для доверенных окружений

Уже есть uv sync --locked, package=false и группа dev. Установщик, uv.lock и группы
не меняются. Переключаем расположение кэша и явно выбираем hardlink только
для новой команды. Без общего тома Linux и так пытался создать ссылки, но переходил на копии.
Команда не задаёт глобальных настроек и не меняет CI. Отдельная проба mktemp -d
в /workspace и ln из него в checkout дала 65040:1201587 nlink 2 с обеих сторон.
Данные эксперимента хранились отдельно в собственной лаборатории.

~~~sh
for d in D E; do cp "$src/justfile" "$d/"; done
(cd D && export UV_CACHE_DIR="$lab/shared" UV_LINK_MODE=hardlink &&
 { time just setup-backend; time just setup-backend; })
(cd D && time just setup-shared "$lab/shared") & a=$!
(cd E && time just setup-shared "$lab/shared") & b=$!
wait "$a" && wait "$b"
python count.py shared npmcache D/.venv D/node_modules D E/.venv E/node_modules E
f=.venv/lib/python3.14/site-packages/homeassistant/core.py
stat -c '%d:%i %h' D/$f E/$f
find shared -samefile D/$f -exec stat -c '%d:%i %h' {} +
for d in A D E; do uv pip freeze --python "$d/.venv/bin/python" | sha256sum; done
(cd D && time just ci) & a=$!
(cd E && time just lint-backend contracts) & b=$!
wait "$a" && wait "$b"
~~~

~~~text
path dirs symlinks regular multi_link_regular added_unique added_bytes cumulative_unique cumulative_bytes
shared 5028 145 69140 68277 74313 830615552 74313 830615552
npmcache 388 0 222 0 610 93999104 74923 924614656
D/.venv 4649 4 68758 68277 5134 27709440 80057 952324096
D/node_modules 910 19 8143 0 9072 204636160 89129 1156960256
D 5672 23 78090 68277 1302 20828160 90431 1177788416
E/.venv 4649 4 68758 68277 5134 27709440 95565 1205497856
E/node_modules 910 19 8143 0 9072 204636160 104637 1410134016
E 5672 23 78090 68277 1302 20828160 105939 1430962176
homeassistant/core.py D E shared/archive-v0/vLrdgAMs-76TCbaG: 65040:540990 nlink=3
freeze A D E F G: 279f384e3c8527bb70ef104edef2bbedb21a216d555846347fc76f86c7404e41
D E setup-shared wall: 19.256 19.941 s
F G setup-backend wall: 1.761 1.781 s
~~~

В D Python уже установлен, в E чистый. Для двух новых .venv одновременно
повторить пару фоновых команд в чистых F и G с export UV_CACHE_DIR="$lab/shared"
UV_LINK_MODE=hardlink и just setup-backend. Проверка в одноразовых копиях:

~~~sh
export UV_CACHE_DIR="$lab/shared" UV_LINK_MODE=hardlink
uv pip install --no-deps --python G/.venv/bin/python idna==3.10
for d in F G; do "$d/.venv/bin/python" -c 'import idna; print(idna.__version__)'; done
(cd G && just setup-backend)
uv pip freeze --python G/.venv/bin/python | sha256sum
# После удаления только своей временной G
F/.venv/bin/python -c 'import homeassistant.core,idna; print(idna.__version__)'
~~~

Получены 3.20 и 3.10, затем исходный SHA256, F импортирует HA и 3.20.
В отдельной пробе с пустым приватным UV_CACHE_DIR и uv venv --python 3.14 probe
выполнены uv pip install --link-mode=hardlink --python probe/bin/python idna==3.20
и uv cache clean **только для этой пробы**. У idna/core.py сохранился
65040:756193, nlink 2 → 1, idna.encode("test") вернул b'test'.

<a id="maintenance"></a>

### Гретчину

- Один приватный каталог uv на пользователя, том и группу доверия вне удаляемых checkout.
  Одинаковая версия uv сокращает дублирование поколений кэша. На разных ФС
  предупреждение о копировании означает, что экономии может не быть.
- Отдельные .venv, node_modules, .mypy_cache и результаты сборки в каждом checkout.
  Установленные файлы считаем неизменяемыми. Запись на месте, включая chmod, видна
  соседям. Для недоверенного кода или правок внутри site-packages использовать
  отдельный кэш и UV_LINK_MODE=copy с новой .venv.
- При уборке завершённых задач не удалять общий кэш. В согласованное окно без установок
  для известного каталога достаточно uv cache prune с явно заданным UV_CACHE_DIR.
  Не удалять вручную части хранилища. Очистка последней ссылки на файл освобождает
  блоки. Удаление ссылки из кэша раньше окружений приводит к повторной загрузке
  и возможному росту расхода при следующей установке. [Документация uv](https://docs.astral.sh/uv/concepts/cache/).
