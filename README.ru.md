**[English](README.md)** · **Русский**

[Руководство пользователя](docs/user/ru/README.md) · [User guide](docs/user/en/README.md)

# Brewery

Планируйте и ведите цельнозерновые варки в Home Assistant. Импортируйте рецепт BeerJSON, пересчитайте ингредиенты, подготовьте осмотическую воду и пройдите путь от затирания до внесения дрожжей. Brewery ведёт журнал. Оборудованием управляете вы.

- Ведите каталог рецептов и партий, отправляйте покупки и задачи подготовки в списки Home Assistant. После выпуска v1.2.0 в ветке разработки появился [подбор навесок хмеля и паспорта упаковок с датами по месяцу и году](docs/user/ru/hopping.md).
- Записывайте внесения, температуру, объём, плотность и pH. Сопоставляйте план с отчётом по итоговому объёму, выходу экстракта, графикам и показаниям приборов.
- Экспортируйте BeerJSON или создайте новый рецепт по завершённой партии.
- В ветке разработки доступна [экстрактная варка](docs/user/ru/planning.md#extract) со смешиванием, термообработкой или кипячением при положительном объёме основной воды.
- В ветке разработки доступно [медоварение](docs/user/ru/planning.md#mead), включая сайзер и пимент на соке. Для оптики в новых партиях WCF = 1 служит приближением для небродившего сусла. Распознанные стили BJCP Mead 2026 отображаются на русском или английском.
- В ветке разработки также доступен [ручной учёт шпунт-аппаратов](docs/user/ru/integrations.md#spunding) и [сеансы принудительной карбонизации](docs/user/ru/integrations.md#carbonation) и [сеансы карбонизации праймером](docs/user/ru/integrations.md#priming).
- В принудительных сеансах доступны теоретический баланс массы CO₂ и отдельная запись фактически поданных граммов. См. [принудительная карбонизация](docs/user/ru/integrations.md#carbonation).
- Сеанс карбонизации открывается из списка в обзоре. Основание расчёта и история раскрываются на месте. [Руководство по карбонизации](docs/user/ru/integrations.md#carbonation)
- В ветке разработки доступно [шпунтование](docs/user/ru/integrations.md#spunding-sessions) с расчётом равновесного давления и ручным журналом. Связанное брожение может предложить датчик температуры пива и показать историю SG рядом с ручными замерами.

Язык карточек зависит от профиля Home Assistant (русский или английский). [Что доступно в вашей версии](docs/user/ru/README.md#versions).

## Установка

[![Открыть Brewery в Marketplace Home Assistant](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=Edheltur&repository=ha-brewery&category=integration)

Нужны **Home Assistant 2026.11.0 или новее** и права администратора для настройки. Нажмите кнопку выше или откройте **Настройки → Marketplace → Добавить по ссылке** и введите `Edheltur/ha-brewery`. Подключите GitHub по запросу. Выберите **Brewery → Установить** и завершите [настройку интеграции](docs/user/ru/installation.md). Перезапустите HA по запросу.

## Дашборд

Добавьте **Brewery** для каталога и при желании **Brewery — Current brew** для быстрого доступа к варке. См. [настройку, пример Panel и ресурсы YAML](docs/user/ru/installation.md#cards).

## Первая варка

[Импортируйте рецепт](docs/user/ru/recipes.md), [запланируйте партию](docs/user/ru/planning.md) и [начните варку](docs/user/ru/brew-day.md). Перед завершением запишите каждый перелив и внесение дрожжей. [Изучите отчёт](docs/user/ru/reports.md) перед следующей варкой. Для долива и навески используйте [расчёт корректировки плотности](docs/user/ru/measurements.md#gravity-correction). Режимы для экстрактного пива и медовухи описаны в разделе [«Приготовление сусла»](docs/user/ru/planning.md#extract).

Готовьте рецепты во внешнем редакторе. Поддерживаются шаги затирания `infusion`, `temperature` и `sparge`. См. [возможности и ограничения](docs/user/ru/README.md#scope).

## Связанные интеграции

- [Редактор воды](docs/user/ru/planning.md) показывает целевой выход и объём после кипа для черновика до сохранения.
- [Fermentation](https://github.com/Edheltur/ha-fermentation) ведёт наблюдение за брожением и поддерживает связь с отдельными переливами.
- [Gas Management](https://github.com/Edheltur/ha-gas-management) независимо ведёт учёт остатка CO₂ в баллонах.

## Документация

[Разработка](CONTRIBUTING.md) · [Выпуск версий](docs/release.md) · [Функциональная спецификация](docs/ha-brewery.md) (на русском)

## Лицензия

Собственные материалы проекта распространяются под [MIT-0](LICENSE). Лицензия не изменяет условия использования сторонних материалов, в том числе внешних справочников. См. [THIRD_PARTY.md](custom_components/brewery/THIRD_PARTY.md).

Карточка поставляет ApexCharts.js по [Open-Source Project Exception](https://apexcharts.com/legal/terms/). Условия использования ApexCharts определяет [лицензия Apex](https://apexcharts.com/license/).
