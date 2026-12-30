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
