# BREW-0212 · Reconnect в штатном Home Assistant

Два прогона на Home Assistant Core 2026.11.0, Home Assistant Frontend 20261028.4 и Chromium 158.0.8127.0. Реальный backend Brewery 1.0.0 оставался тем же. Контрольная карточка собрана из master `6112f6f8be3d2897af5d53310513ab71e980b23e`, вторая из дерева исправления PR #322. Номер Core получен из ответа `get_config`, номер Brewery из ответов `manifest/get` на новом сокете. SHA-256 тела каждого фактически полученного JS проверен против файла на диске. HA Frontend взят из установленного пакета 20261028.4, обе версии Brewery собраны с manifest 1.0.0. Номера версий в ресурсе и backend равны, в sessionStorage не появилось ключей `brewery:frontend-reload:*`.

Замеры после исправлений относятся к HEAD `45fb87323a4e36e919f994cf163b74483476b1b2` и указанному ниже blob планирования. Последующая правка обработки `batch_started` меняет этот blob. Для неё предусмотрена отдельная направленная регрессия, замер reconnect на изменённой сборке не повторялся.

## Как повторить

1. Развернуть настоящий HA Core с указанным Frontend и Brewery. Добавить `custom:brewery-card` в отдельную Lovelace Panel с History по умолчанию. На тестовом dashboard заменить ресурс `brewery-card.js` и сопутствующие файлы свежей сборкой `just build-frontend`. Для каждого прогона открыть новый контекст Chromium, войти и открыть запланированную партию. Перейти на «Технология», открыть редактор воды и изменить объём затора. Довести прокрутку до 265 CSS px.
2. Перед загрузкой страницы добавить приведённый ниже наблюдатель сокетов через Playwright `page.addInitScript`. Перед обрывом сохранить ссылки через `locator.evaluate` на исходный host, `host.shadowRoot.firstElementChild` (mount), `mount.__vue_app__`, поле воды, `document` и текущий маркер `history.state?.["ha-brewery/navigation"]`. Снять `performance.timeOrigin`, `performance.getEntriesByType("navigation").length`, `document.scrollingElement.scrollTop` и список ключей обновления frontend. Для идентичности сравнить ссылки через `===`, без сериализации DOM и Vue.
3. Закрыть только открытый сокет `/api/websocket` кодом 4000. Наблюдать через `page.on("websocket")` новый сокет, исходящий `lovelace/config` и успешные ответы `manifest/get` для Brewery. Повторно разрешить локаторы карточки и поля после обновления Lovelace. Снять те же значения и проверить, что прежний host отсоединён. Playwright не подменяет ответы и не создаёт оболочку вручную.
4. Один раз нажать «Сохранить водоподготовку». Повторно открыть редактор и сравнить записанное значение. Закрыть редактор, выполнить один браузерный Back и дождаться каталога. Сосчитать `brewery/batches/set_water_volumes` на новом сокете и `popstate`.

```js
await page.addInitScript(() => {
  window.brewObservedSockets = [];
  window.WebSocket = class extends window.WebSocket {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).pathname === "/api/websocket")
        window.brewObservedSockets.push(this);
    }
  };
});
// После снимка ссылок и значений.
await page.evaluate(() => {
  window.brewObservedSockets.find((socket) => socket.readyState === WebSocket.OPEN)
    .close(4000, "BREW-0212");
});
```

## Измерения

### Контроль до реализации

```json
{
  "chromium": "158.0.8127.0",
  "versions": {
    "haCore": "2026.11.0",
    "breweryBackend": "1.0.0"
  },
  "assets": {
    "app.b5128a74bf2d8376.js": {
      "path": "/frontend_latest/app.b5128a74bf2d8376.js",
      "sha256": "81d3215543a41854bedb8fc8c2a6d28df878bd3c548f7a011a9909818c550656",
      "matchedDisk": true
    },
    "brewery-card.js": {
      "path": "/local/brewery/brewery-card.js",
      "sha256": "e30a593ed05e5e2d50ec503fd82d3edb56de03ecad364d860f3d398940e0d896",
      "matchedDisk": true
    }
  },
  "observed": {
    "oldTimeOrigin": 1798011122927.8,
    "navigationEntriesBefore": 1,
    "navigationEntriesAfter": 1,
    "reloadKeysBefore": [],
    "reloadKeysAfter": [],
    "draftBefore": "25",
    "coldFrames": 0,
    "sameHistory": true,
    "scrollBefore": 265,
    "scrollAfter": 265,
    "technology": "true",
    "sameDocument": true,
    "timeOrigin": 1798011122927.8,
    "sameHost": false,
    "sameMount": false,
    "sameApp": false,
    "oldConnected": false,
    "inputSame": false,
    "draft": "25"
  },
  "observedFrames": {
    "socketOpens": 1,
    "socketCloses": 1,
    "lovelaceConfig": 1,
    "volumeSaves": 0,
    "manifestVersions": [
      "1.0.0",
      "1.0.0",
      "1.0.0"
    ]
  },
  "configReads": [
    "{\"type\":\"lovelace/config\",\"url_path\":\"lovelace-brew\",\"force\":false,\"id\":34}"
  ],
  "saveBack": {
    "volumeSaves": 1,
    "volumeReopened": "25",
    "backCalls": 1,
    "popstates": 1,
    "destination": "catalog"
  }
}
```

### После исправлений в #322

```json
{
  "chromium": "158.0.8127.0",
  "versions": {
    "haCore": "2026.11.0",
    "breweryBackend": "1.0.0"
  },
  "assets": {
    "app.b5128a74bf2d8376.js": {
      "path": "/frontend_latest/app.b5128a74bf2d8376.js",
      "sha256": "81d3215543a41854bedb8fc8c2a6d28df878bd3c548f7a011a9909818c550656",
      "matchedDisk": true
    },
    "brewery-card.js": {
      "path": "/local/brewery/brewery-card.js",
      "sha256": "11d6139e31e71655d3ccb234fea15143bb09407707aac2b4b5c949eb65912262",
      "matchedDisk": true
    }
  },
  "observed": {
    "oldTimeOrigin": 1798011173094.4,
    "navigationEntriesBefore": 1,
    "navigationEntriesAfter": 1,
    "reloadKeysBefore": [],
    "reloadKeysAfter": [],
    "draftBefore": "24",
    "coldFrames": 0,
    "sameHistory": true,
    "scrollBefore": 265,
    "scrollAfter": 265,
    "technology": "true",
    "sameDocument": true,
    "timeOrigin": 1798011173094.4,
    "sameHost": false,
    "sameMount": true,
    "sameApp": true,
    "oldConnected": false,
    "inputSame": true,
    "draft": "24"
  },
  "observedFrames": {
    "socketOpens": 1,
    "socketCloses": 1,
    "lovelaceConfig": 1,
    "volumeSaves": 0,
    "manifestVersions": [
      "1.0.0",
      "1.0.0",
      "1.0.0"
    ]
  },
  "configReads": [
    "{\"type\":\"lovelace/config\",\"url_path\":\"lovelace-brew\",\"force\":false,\"id\":34}"
  ],
  "saveBack": {
    "volumeSaves": 1,
    "volumeReopened": "24",
    "backCalls": 1,
    "popstates": 1,
    "destination": "catalog"
  },
  "planningSourceGitBlob": "cc631ff3980335947351000fac05b9a130f0124e"
}
```

Физический Android Companion проверяется отдельно.
