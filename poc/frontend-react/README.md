# React PoC для T15

Сценарий из [ADR T15 § 2](../../docs/adr/T15_01-frontend.md#2-сравнительный-poc) для HA 2026.11.0 / frontend 20261028.4. Два профиля заданы локально, соответствие стилю отмечено у `pale_hoppy`.

## Сборка

Из этого каталога, с Node.js 24 или 26 и npm 11:

```sh
npm ci --ignore-scripts
npm run check
npm run build
wc -c dist/brewery-react-poc.js
gzip -n -c dist/brewery-react-poc.js | wc -c
```

Команда `check` запускает TypeScript strict, включая [отрицательные примеры](checks/types.tsx). Каждая директива `@ts-expect-error` проверяет, что ошибка по-прежнему диагностируется. Удалите директиву у примера, чтобы увидеть исходную диагностику. Vite собирает граф импортов карточки, поэтому проверочные примеры в поставку не попадают.

## Запуск в Lovelace

Скопируйте `dist/brewery-react-poc.js` и `dist/THIRD-PARTY-NOTICES.md` в `www/` каталога конфигурации HA. Добавьте ресурс Lovelace `/local/brewery-react-poc.js` типа `module`. Добавьте тестовую карточку и строку штатного селекта в тот же вид. В примере предполагается, что помощник `input_select.poc_state` создан с двумя произвольными вариантами.

```yaml
cards:
  - type: custom:brewery-react-poc
    late_fixture: true
  - type: entities
    entities:
      - input_select.poc_state
```

Штатная строка загружает определение `ha-select`. Карточка ждёт `customElements.whenDefined("ha-select")`, поскольку React определяет наличие DOM-свойств при рендере. Без регистрации селекта карточка останется пустой. Загрузка штатного контрола вне такого стенда зависит от внутреннего frontend HA.

В DevTools выберите хост `<brewery-react-poc>` на вкладке Elements и выполните следующий код в Console. Для проверки без автоматизации сначала откройте список, затем поменяйте состояние посторонней сущности из другой вкладки HA. Список должен остаться открыт, а фокус — на том же элементе.

```js
const card = $0;
const select = card.shadowRoot.querySelector("ha-select");
const fixture = card.shadowRoot.querySelector("brewery-poc-late-profile");
console.assert(!customElements.get(fixture.localName));
const { defineLateProfile } = await import("/local/brewery-react-poc.js");
defineLateProfile();
await Promise.resolve();
console.assert(fixture.selected === fixture.profiles[0]);
card.setConfig({ selected_profile_id: "pale_hoppy", late_fixture: true });
```

Убедитесь, что после внешнего изменения ID поменялись значение селекта и подпись, а сам `ha-select` сохранил идентичность. Удалите и верните карточку в тот же родительский узел, откройте список и снова выберите профиль. Для проверки темы переключите светлую и тёмную темы HA и проверьте цвет подписи и меню. CSS карточки локален для её Shadow DOM.

## Замеры и контракты

| Показатель | React |
| --- | --- |
| Runtime | React и React DOM 19.3.1, Scheduler 0.28.0, MIT |
| Сборка и типы | Vite 8.4.1, TypeScript 6.0.3 |
| Production JS | 221 378 байт |
| Production JS, `gzip -n` | 68 479 байт |
| CSS | 134 исходных байта встроены в JS, отдельного ресурса нет |
| Рукописные строки в `src/`, включая пустые | 238 всего, из них 83 адаптер карточки, 53 фикстура с адаптером поздней регистрации, 24 декларации JSX |

Штатный селект получает `options` и `value` как DOM-свойства. Для события нужен регистрозависимый `onselected` и ручная декларация JSX. Карточка сохраняет ссылку на входящий `hass`. Сценарий не читает состояние HA, поэтому обновление `hass` не запускает рендер. При отключении React размонтирует дерево, при подключении создаёт корень заново.

Для ещё не зарегистрированного элемента React может передать значение как атрибут. Фикстура ждёт регистрации и присваивает объекты по ссылке через callback-ref. Возвращаемый cleanup защищает от записи в снятый элемент или применения устаревших свойств.

TypeScript проверяет объявленные свойства, обработчик, callback, поле профиля и тег. Он доверяет ручной декларации внешнего элемента и допускает неизвестные JSX-атрибуты с дефисом. Совпадение декларации и реального контракта проверяется запуском в HA. Эксперимент использует собственный компонент `ProfileOption` для подписи и текстовый `label` для вариантов штатного селекта.

Источники контрактов: [Custom card в HA](https://developers.home-assistant.io/docs/frontend/custom-ui/custom-card/), [ha-select для frontend 20261028.4](https://github.com/home-assistant/frontend/blob/20261028.4/src/components/ha-select.ts), [Custom Elements в React](https://react.dev/reference/react-dom/components#custom-html-elements).

## Проверено

- Чистая установка из lockfile и повторная сборка дают побайтно одинаковый JS. Без директив `@ts-expect-error` TypeScript выдал все 10 ожидаемых диагностик.
- В Lovelace на HA 2026.11.0 и Chromium 158 штатное меню открывается и принимает выбор внутри Shadow DOM. Изменение тестового `input_select` через HA обновило `hass`. Открытое меню, фокус и идентичность `ha-select` сохранились. Наблюдатель не зафиксировал мутаций в дереве карточки.
- Внешний `setConfig` обновил селект и подпись. Отключение размонтировало дерево, повторное подключение восстановило выбор. Селект продолжил принимать события после подключения.
- Отложенная регистрация сохранила ссылки на объекты и обновила подпись без нового пользовательского ввода. Проверены наследование `--primary-text-color` и изоляция отступов за пределами карточки.
