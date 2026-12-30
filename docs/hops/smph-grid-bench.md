# Как повторить сравнение сеток SMPH

[Протокол и результаты](smph-grid.md) · [BREW-0357](../tasks/BREW-0357.md)

Это снимок эксперимента на ядре `b78aeabc`. Скрипт предназначен для отдельного процесса Linux с CPython 3.14. В нём подменяются функции только в памяти этого процесса. Область применения ограничена экспонентой 06 без замеров и отбора. Второй точки входа в интеграции нет.

## Запуск

Выполнить из корня репозитория с этим документом и указанной ревизией в истории Git. Стенд использует стандартную библиотеку Python. Временная копия ядра не зависит от текущего состояния рабочей ветки. Для привязки к CPU при замерах использовался `taskset -c 3` перед командой Python. Для быстрой сверки без серии замеров можно передать скрипту `--once`.

```bash
set -eu
bench_dir=$(mktemp -d)
mkdir "$bench_dir/domain"
git archive b78aeabcf4368c6c94bc801574f2fe56affb5860:custom_components/brewery/domain/calculations | tar -xf - -C "$bench_dir/domain"
sed -n '/^```python$/,/^```$/p' docs/hops/smph-grid-bench.md | sed '1d;$d' > "$bench_dir/bench.py"
python3.14 "$bench_dir/bench.py" > "$bench_dir/rows.jsonl"
printf '%s\n' "$bench_dir/rows.jsonl"
```

## Входы и выходы

- Кортеж профиля в `cases` задаёт плановые объём в литрах и солодовую SG после кипа, те же величины для уточнения, длительность кипа в минутах, испарение в л/ч и внесения. U1–U6 используют профиль C1 с заменой объёма уточнения из `extra_volumes`. В C и U на 50-й минуте добавляется объём лактозы. Оба режима используют погружной чиллер.
- Строка внесения задаёт минуты от начала кипа, граммы, долю AA по рецепту, долю AA по этикетке и сохранность F. Далее при необходимости указаны BA и эталонная потеря L по рецепту, BA и L пачки. По умолчанию BA = 0,0475 и L = 0,35, пачка наследует их из рецепта. Все положительные порции в первый момент внесения изменяемые, последующие фиксированы.
- В JSONL одна запись на запуск. Ключ пары — `name` и `op` (P — подбор, R — уточнение), `start` — первая сетка. Для времени исключить `turn = 0`, взять медиану и максимум `wall` в мс по шести повторам. В `cpu` записаны мс процессорного времени. В `g` каждый элемент содержит плотность, затраты ячеек этой сетки и сколько оценок уже потрачено до её подготовки. Общие расходы `eval` и `cell` включают все проходы.
- В `L`, `A` и `R` сохраняются исходы по этикетке, с учётом старения и для уточнения. У численных корней `bracket` ограничивает коэффициент, `width` — ширина в граммах, `lo` и `hi` — нижняя и верхняя границы невязки, `dev` — отклонение прямого расчёта от цели до округления. Поля `m` и `ibu` на верхнем уровне дают итоговые граммы и базовый прогноз. При отказе это сохранённый вариант.
- Порядок проверок важен для воспроизведения. После численных допусков проверяем однозначность дозы и направления до дополнительных затрат на применимость и прямую невязку. Отрицательный ответ оставляет корень в поиске. Положительный всё ещё требует штатных доказательств. При необходимости сузить неточную опору этот ограниченный стенд останавливает проверку через `assert`. На выборке такой случай не возникал. Скрипт воспроизводит парный прогон. Независимый контроль высокой точности описан в [методике](smph-grid.md#как-сравнивали).

## Стенд

```python
"""Stand-only kernel. Inputs restricted to 06, no samples, 100 °C, no withdrawal."""

import json
import signal
import sys
import time
from dataclasses import replace
from decimal import Decimal
from fractions import Fraction
from itertools import pairwise
from math import ceil
from random import Random

from domain import hop_recommendation as hr
from domain import smph_kinetic_bounds as kb
from domain import smph_search as ss
from domain._smph_cell_bounds import (
    TransitionBounds,
    contact_weight_bounds,
    rate_bounds,
)
from domain._smph_interval import Interval
from domain._smph_model import BudgetExhausted, WorkBudget
from domain.hot_wort_profile import CoolingMethod, build_hot_profile
from domain.smph_forecast import HopForm, HopPortion, HopUse
from domain.smph_kinetics import prepare_hot_kinetics

P = Interval.point
zero, one, two = P(0), P(1), P(2)
old_piece = kb._integrate_piece
ss._LIMIT = Decimal("0.01")


def node(law, t):
    c = law.at(t)
    assert c.low > 0 and c.high < 101
    return (c, *rate_bounds(c), contact_weight_bounds(c))


def hull(x, y):
    return Interval(min(x.low, y.low), max(x.high, y.high))


def piece(law, start, stop, **opt):
    if law.boiling:
        return old_piece(law, start, stop, **opt)
    assert not opt["flow"].high and opt["depletion"] is None
    v = opt["volume"]
    tr, u = TransitionBounds(), zero
    for first, last in pairwise(kb._integration_times(law, start, stop)):
        duration = last - first
        n = max(1, ceil(duration.high * opt["grid"]))
        h = duration / P(n)
        left = node(law, first)
        for i in range(n):
            opt["budget"].spend()
            right = node(law, last if i + 1 == n else first + h * P(i + 1))
            mid = node(law, first + h * P(i + 0.5))

            def integral(j):
                return Interval((h * mid[j]).low, (h * (left[j] + right[j]) / two).high)

            temp = hull(left[0], right[0])
            v = v - h * kb._evaporation_rate(temp, opt["evaporation"])
            assert v.low > 0
            a = (zero - integral(1)).exp()
            d = (zero - integral(2)).exp()
            loss = (
                h
                * h
                / two
                * hull(left[1], right[1])
                * hull(left[2], right[2])
                * Interval((a * d).low, one.high)
            )
            b = one - a - loss
            tr = tr.then(
                TransitionBounds(
                    a, Interval(max(b.low, zero.low), min(b.high, one.high)), d
                )
            )
            if temp.high < kb.THETA.low:
                u += integral(3)
            elif temp.low > kb.THETA.high:
                u += h
            else:
                u += h * contact_weight_bounds(temp)
            left = right
    return kb._Piece(tr, u, v, stop)


kb._integrate_piece = piece


# volume/sg, volume/sg on brew day, duration, hourly evaporation, rows
# rows = elapsed min, g, recipe AA, package AA, F, optional BA,L, optional package BA,L
C = (
    30.173913043478258,
    1.0643015073172122,
    29.33395915117584,
    1.059824782648382,
    60,
    4.448695652173917,
)
M = (0, 32.065217391304344, 0.131, 0.131, 0.9918086788310664, 0.0475, 0.25, 0.05, 0.15)
F = (45, 4, 0.10, 0.10, 1)


def mix(g, aa):
    return [
        (0, g, aa, aa * 0.97, 0.90),
        (45, 10, 0.08, 0.078, 0.82),
        (60, 12, aa, aa * 0.97, 0.90),
    ]


def cz(vol, aa, now):
    return [
        (t, vol * 0.1 / aa * r, aa, aa, now / aa, 0.04, 0.35)
        for t, r in [(0, 0.3), (30, 0.5), (75, 0.2)]
    ]


cases = {
    "C1": (*C, [M]),
    "C2": (*C, [M, F]),
    "C3": (*C, [(0, 64.13, *M[2:]), F]),
    "C4": (*C, [(*M[:3], 0.01, *M[4:]), F]),
    "R1": (
        25,
        1.05,
        23,
        1.054,
        60,
        2,
        [(0, 100, 0.10, 0.097, 0.9), (60, 12, 0.10, 0.097, 0.90)],
    ),
    "R2": (25, 1.05, 26, 1.048, 60, 2, mix(80, 0.10)),
    "R3": (
        25,
        1.05,
        25.5,
        1.048,
        60,
        2,
        [
            (0, 10, 0.10, 0.097, 0.90),
            (10, 10, 0.08, 0.078, 0.82),
            (60, 8, 0.10, 0.097, 0.90),
        ],
    ),
    "R4": (
        25,
        1.05,
        23,
        1.054,
        60,
        2,
        [
            (0, 140, 0.10, 0.097, 0.90),
            (10, 60, 0.08, 0.078, 0.82),
            (60, 8, 0.10, 0.097, 0.90),
        ],
    ),
    "R5": (
        25,
        1.05,
        26,
        1.047,
        60,
        0,
        [(0, 37.5, 0.1, 0.1, 1), (0, 75, 0.1, 0.1, 0.5)],
    ),
    "R6": (
        25,
        1.05,
        24,
        1.052,
        60,
        6,
        [(0, 90, 0.1, 0.098, 0.91), (10, 60, 0.1, 0.095, 0.85)],
    ),
    "R7": (22, 1.05, 21, 1.052, 60, 3, [(30, 25, 0.06, 0.06, 5.927124608591022 / 6)]),
    "R8": (
        25,
        1.05,
        24,
        1.053,
        60,
        0,
        [(0, 20, 0.10, 0.091, 0.8, 0.04, 0.35), (60, 20, 0.10, 0.091, 0.8, 0.04, 0.35)],
    ),
    "P1": (25, 1.048, 26, 1.046, 90, 3, cz(25, 0.0351, 0.0271)),
    "P2": (35, 1.048, 34, 1.050, 90, 3, cz(35, 0.087, 0.0712)),
    "S1": (8, 1.032, 8.5, 1.030, 30, 1.2, [(0, 4, 0.07, 0.079, 0.94)]),
    "S2": (12, 1.039, 11.4, 1.042, 45, 2, [(0, 9, 0.065, 0.060, 0.87)]),
    "S3": (
        16,
        1.044,
        16.7,
        1.042,
        60,
        2,
        [(0, 11, 0.12, 0.114, 0.95), (50, 6, 0.063, 0.071, 0.66)],
    ),
    "S4": (
        20,
        1.058,
        19,
        1.062,
        75,
        3.8,
        [
            (0, 12, 0.13, 0.14, 0.95),
            (0, 8, 0.08, 0.084, 0.79),
            (60, 14, 0.056, 0.06, 0.88),
        ],
    ),
    "S5": (
        23,
        1.095,
        24,
        1.091,
        90,
        3.2,
        [(0, 35, 0.135, 0.14, 0.93), (70, 10, 0.085, 0.081, 0.87)],
    ),
    "S6": (28, 1.112, 26.8, 1.118, 120, 4.2, [(0, 50, 0.12, 0.115, 0.96)]),
    "S7": (
        32,
        1.049,
        31.2,
        1.051,
        60,
        4,
        [
            (0, 20, 0.105, 0.115, 0.93),
            (30, 14, 0.064, 0.059, 0.88),
            (55, 12, 0.07, 0.074, 0.78),
        ],
    ),
    "S8": (
        35,
        1.067,
        33,
        1.072,
        90,
        4.5,
        [
            (0, 38, 0.14, 0.148, 0.87),
            (0, 21, 0.092, 0.096, 0.81),
            (65, 19, 0.07, 0.068, 0.92),
            (85, 12, 0.085, 0.079, 0.91),
        ],
    ),
    "S9": (38, 1.045, 39, 1.043, 45, 5, [(15, 48, 0.06, 0.062, 0.76)]),
    "S10": (
        40,
        1.052,
        38,
        1.055,
        60,
        4,
        [(0, 28, 0.125, 0.129, 0.905), (48, 16, 0.061, 0.063, 0.83)],
    ),
    "B1": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.09974898935877045, 0.91)]),
    "B2": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.09974798581796589, 0.91)]),
    "B3": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.1, 0.9943876705167143)]),
    "B4": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.1, 0.9943764905774484)]),
    "B5": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.049571887036954185, 0.91)]),
    "B6": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.049571634895758984, 0.91)]),
    "B7": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.09974851267439193, 0.91)]),
    "B8": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.09974846249735171, 0.91)]),
    "B9": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.04957176726957206, 0.91)]),
    "B10": (20, 1.05, 19.5, 1.052, 60, 3, [(0, 20, 0.1, 0.049571754662512305, 0.91)]),
    "S11": (12, 1.041, 12.4, 1.04, 45, 2, [(45, 18, 0.065, 0.065, 0.34)]),
    "S12": (
        20,
        1.058,
        19.2,
        1.061,
        60,
        3,
        [(55, 48, 0.09, 0.092, 0.73), (60, 24, 0.11, 0.099, 0.89)],
    ),
    "B11": (20, 1.05, 19.5, 1.052, 60, 3, [(60, 20, 0.1, 0.1, 0.5216131765242464)]),
    "B12": (20, 1.05, 19.5, 1.052, 60, 3, [(60, 20, 0.1, 0.1, 0.5216192200701559)]),
}
extra_volumes = [
    29.365366496168065,
    29.36556276412073,
    29.365459723423648,
    29.36546953682121,
    29.36546443385445,
    29.365464826390472,
]


def row(t, g, a, ap, f, b=0.0475, l=0.35, bp=None, lp=None):
    form = HopForm.PELLET
    return (
        HopPortion(HopUse.BOIL, t, g, a, b, 1, l, form),
        hr.PackageChemistry(ap, bp or b, lp or l, f, form),
    )


def data(name):
    v, s, v2, s2, m, e, rows = cases[name]
    r, p = zip(*(row(*h) for h in rows))
    return r, p, hr._package_rows(r, p), hr._selection(r, None)


def context(name, op, cells):
    v, s, v2, s2, m, e, rows = cases[name]
    sugar = ((50, 0.38347826086956516),) if name.startswith(("C", "U")) else ()
    cells.spend(len(rows) + len(sugar))
    pr = build_hot_profile(
        boil_minutes=m,
        post_boil_l=v if op == "P" else v2,
        evaporation_l_hour=e,
        method=CoolingMethod.IMMERSION,
        boil_additions=sugar,
        event_minutes=tuple(x[0] for x in rows),
    )
    return hr.PlanningForecast(
        pr,
        prepare_hot_kinetics(pr, budget=cells),
        s if op == "P" else s2,
        post_boil_ph=5.25,
    )


def pinned(name):
    return context(name, "P", WorkBudget(12000)).forecast(data(name)[2]).ibu_42


prepare0, verify0, find0 = (
    ss.prepare_hot_kinetic_bounds,
    ss._Search.verify,
    ss.find_closest_hop_scale,
)


def prepare(*a, **kw):
    before = stats["cells"].remaining
    result = prepare0(*a, **kw)
    stats["g"].append(
        (
            kw["cells_per_minute"],
            before - stats["cells"].remaining,
            100 - stats["ev"].remaining,
        )
    )
    return result


# Fast product checks can reject the candidate, never the underlying root.
# Let the original bisect/contract continue with its proven endpoints.
def verify(self, *args):
    factor, box, point = args
    if (
        isinstance(point, ss.Enclosure)
        and point.ibu.low >= -ss._LIMIT
        and point.ibu.high <= ss._LIMIT
        and ((P(box.high) - P(box.low)) * self.scaled_grams).high <= ss._LIMIT
    ):
        r = ss.Root(factor, box.interval, point.ibu)
        if gate.localized(r) is None or (
            cap is not None and Fraction(r.bracket.high) > cap
        ):
            stats["round"] += 1
            return None
        if age_anchor and hr._direction(age_anchor, hr._Scale.from_root(r)) is None:
            stats["dir"] += 1
            if age_anchor.low != age_anchor.high:
                stats["anchor"] += 1
            return None
    return verify0(self, *args)


# Share completed bounds and start the next column at the finest one.
def find(pr, rows, sel, **kw):
    global gate, cap, age_anchor
    plan = not kw.get("expand")
    W = sum(Fraction(str(x.grams)) for x, on in zip(rows, sel) if on)
    V = Fraction(str(pr.inputs.post_boil_l))
    cap = 1 + V / W if plan else None
    gate = hr._Dosing(rows, sel, W + V if plan else None)
    age_anchor = None
    key = (
        (
            "A"
            if rows == stats["actual"] and any(x.retention != 1 for x in rows)
            else "L"
        )
        if plan
        else "R"
    )
    if key == "A":
        interval = kw.get("anchor_bounds")
        a = Fraction(kw["anchor"])
        age_anchor = (
            hr._Scale(a, Fraction(interval.low), Fraction(interval.high), interval)
            if interval
            else hr._Scale.point(a)
        )
    k = kw.get("kinetic_bounds") or {}
    start = max(k, default=stats["start"])
    kw.update(
        cells_per_minute=start,
        refine_cells_per_minute=tuple(g for g in (32, 128, 512) if g > start),
    )
    result = find0(pr, rows, sel, **kw)
    stats["roots"][key] = result
    return result


ss.prepare_hot_kinetic_bounds = prepare
ss._Search.verify = verify
hr.find_closest_hop_scale = find


def timeout(*args):
    raise TimeoutError


signal.signal(signal.SIGALRM, timeout)


def run(name, op, start, pin):
    global stats
    r, p, actual, sel = data(name)
    ev, cells = WorkBudget(100), WorkBudget(12000)
    stats = dict(
        ev=ev,
        g=[],
        roots={},
        actual=actual,
        start=start,
        cells=cells,
        round=0,
        dir=0,
        anchor=0,
    )
    signal.setitimer(signal.ITIMER_REAL, 15)
    wall = time.perf_counter_ns()
    cpu = time.process_time_ns()
    try:
        ctx = context(name, op, cells)
        if op == "P":
            out = hr.recommend_hop_doses(ctx, r, p, budget=ev, cell_budget=cells)
        else:
            out = hr.refine_hop_doses(
                ctx,
                actual,
                sel,
                tuple(h.grams for h in actual),
                target_ibu_42=pin,
                budget=ev,
                cell_budget=cells,
            )
    except (TimeoutError, BudgetExhausted) as exc:
        out = "timeout" if isinstance(exc, TimeoutError) else "budget"
    finally:
        cpu = (time.process_time_ns() - cpu) / 1e6
        wall = (time.perf_counter_ns() - wall) / 1e6
        signal.setitimer(signal.ITIMER_REAL, 0)
    rec = dict(
        name=name,
        op=op,
        start=start,
        wall=wall,
        cpu=cpu,
        eval=100 - ev.remaining,
        cell=12000 - cells.remaining,
        **{k: stats[k] for k in ("g", "round", "dir", "anchor")},
    )
    assert rec["anchor"] == 0
    if isinstance(out, str):
        rec.update(status=out)
        return rec
    target = out.target.ibu_42 if op == "P" else pin

    def describe(k, col):
        if col is None:
            return dict(status="skip")
        root = stats["roots"].get(k)
        dose = col.dose if op == "P" else col.proposed or col.current
        direct = col.scenario_forecast if op == "P" else dose.forecast
        reason = col.reason
        obj = dict(
            status="cap"
            if getattr(col, "improved_at_limit", False)
            else reason or "ok",
            m=dose.grams,
            ibu=direct.ibu_42,
        )
        if isinstance(root, ss.Root):
            rows = hr._package_rows(r, p, as_labeled=True) if k == "L" else actual
            scaled = tuple(
                replace(h, grams=h.grams * root.factor) if adjust else h
                for h, adjust in zip(rows, sel)
            )
            W = sum(Decimal(x.grams) for x, on in zip(rows, sel) if on)
            width = float((root.bracket.high - root.bracket.low) * W)
            dev = ctx.forecast(scaled).ibu_42 - target
            low, high = map(float, (root.residual.low, root.residual.high))
            assert width <= 0.01 and max(abs(dev), abs(low), abs(high)) <= 0.01
            obj.update(
                k=root.factor,
                bracket=[float(root.bracket.low), float(root.bracket.high)],
                width=width,
                lo=low,
                hi=high,
                dev=dev,
            )
        return obj

    if op == "P":
        rec.update(
            L=describe("L", out.label),
            A=describe("A", out.aged),
            direction=out.direction,
        )
        chosen = out.suggested
    else:
        rec.update(R=describe("R", out), direction=None)
        chosen = out.proposed or out.current
    rec.update(m=chosen.grams, ibu=chosen.forecast.ibu_42, target=target)
    return rec


def series(idx):
    pin = {n: pinned(n) for n, _ in idx}
    ref = {}
    rng = Random(491)
    for turn in range(1 if "--once" in sys.argv else 7):
        shuffled = idx[:]
        rng.shuffle(shuffled)
        for n, o in shuffled:
            for start in (8, 32) if (idx.index((n, o)) + turn) % 2 else (32, 8):
                z = run(n, o, start, pin[n])
                d = {key: v for key, v in z.items() if key not in ("wall", "cpu")}
                k = n, o, start
                assert ref.setdefault(k, d) == d
                print(json.dumps(dict(turn=turn, **z)), flush=True)


if __name__ == "__main__":
    series([(n, o) for n in cases for o in ("P", "R")])
    for i, vol in enumerate(extra_volumes, 1):
        cases[f"U{i}"] = (C[0], C[1], vol, *C[3:], [M])
    series([(f"U{i}", "R") for i in range(1, 7)])
```
