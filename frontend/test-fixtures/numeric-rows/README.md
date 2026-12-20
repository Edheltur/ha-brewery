# Матрица связанных числовых полей

Из корня репозитория после установки зависимостей проекта и `just generate` запустите в отдельных терминалах.

```sh
PYTHONPATH=. uv run --no-sync python frontend/test-fixtures/numeric-rows/forms.py > /tmp/brewery-numeric-forms.json

python frontend/test-fixtures/action-menus/serve.py /path/to/hass_frontend --numeric-rows

BREW_FORMS_DATA=/tmp/brewery-numeric-forms.json npm exec --no -- vite \
  --config frontend/test-fixtures/numeric-rows/vite.config.ts --port 4158 --strictPort

BREW_PLAYWRIGHT=/path/to/playwright BREW_CHROMIUM=/path/to/chromium \
  node frontend/test-fixtures/numeric-rows/matrix.cjs
```

Сервер компонентов использует HA Frontend 20261028.4. Можно опустить `BREW_PLAYWRIGHT` и `BREW_CHROMIUM`, если доступны пакет Playwright и его Chromium.

Формы создают адаптеры Brewery. Матрица монтирует общий `BreweryForm` с настоящими компонентами HA и проверяет 24 формы на 320/360 CSS px, RU/EN, 16/28 px и светлой/тёмной схемах. Среди них замеры, атомарные пробы на разных стадиях, дополнение перелива в журнале, старый формат плотности и пара планового pH. Проверяются фактические границы полей, видимые подписи и единицы, полезная ширина нативного ввода по отношению к числу, исходные значения, порядок Tab и точность галлонов и °F после изменения размера текста. Отдельное поле исторического объёма с 16 значащими цифрами проверяется при пустом, заполненном и сфокусированном вводе, с обязательностью в дереве доступности и без второго Tab-стопа.

В направленных сценариях проверяется дерево доступности Chromium. Для отсутствующего ARIA-отражения удаляется свойство прототипа, для недоступного `wa-input` скрывается результат поиска в shadow root. Проверяются описание обоих полей, локальная ошибка, повтор, смена и скрытие профиля, изоляция оптики и pH, а также сохранение введённого значения и фокуса при позднем переходе на native-контрол. Матрица не обращается к WS, сквозной прогон Core выполняется отдельно.

Для направленной перепроверки BREW-0175 с теми же двумя серверами запустите `node frontend/test-fixtures/numeric-rows/review-delta.cjs`. Сценарий проверяет равные колонки и перенос на одном черновике, смену языка и числового региона, Tab, клик по видимой подписи и обе причины native fallback при 28 px.
