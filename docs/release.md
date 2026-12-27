# Сопровождение и выпуск Brewery

[Разработка и проверки](../CONTRIBUTING.md) · [Регламент работы](../AGENTS.md).

## Обновление BeerJSON

Обе цепочки сборки читают схемы из [закреплённого снимка BeerJSON](../custom_components/brewery/schemas/vendor/beerjson/UPSTREAM.md). Для обновления откройте отдельный PR. Замените каталог `json/` и файл `LICENSE` их оригиналами из выбранного upstream-коммита. Обновите версию и SHA в `UPSTREAM.md`. Проверьте diff контрактов, генерацию Python-моделей, типы карточки, тесты и содержимое HACS ZIP.

## Выпуск

Вручную запустите [Release brewery](https://github.com/Edheltur/ha-brewery/actions/workflows/release.yml) и выберите ветку с актуальным workflow. GitHub Actions проверит исходники, соберёт и проверит `brewery.zip`, запустит Hassfest и сохранит ZIP как артефакт. Для публикации включите **Publish release** при запуске.

- Из `master` публикуется обычный релиз с версией из `custom_components/brewery/manifest.json`. Перед новым стабильным выпуском обновите эту версию.
- Из другой ветки публикуется предрелиз, по шаблону `v<версия>-dev.<номер запуска>+g<короткий SHA>`. Версия в манифесте внутри ZIP совпадает с тегом.

Тег привязан к SHA запуска. В GitHub Release прикрепляется тот же ZIP, который прошёл проверку.

## Обновление зависимостей и платформы

Для Python dev-зависимостей — [порядок обновления](../CONTRIBUTING.md#качество-python-кода). Для frontend сохраняйте согласованные изменения `package.json` и `package-lock.json`. Runtime-зависимости определяет [manifest.json](../custom_components/brewery/manifest.json).

При повышении минимальной версии HA согласуйте требования, сверяйте `hacs.json`, настройки окружения, проверки и список точек входа интеграции по [CONTRIBUTING.md](../CONTRIBUTING.md). Обновите пользовательское требование в [README](../README.md#installation), [README.ru.md](../README.ru.md#установка) и обеих главах об установке ([RU](user/ru/installation.md), [EN](user/en/installation.md)). Изменение версии интеграции — по явному указанию владельца.
