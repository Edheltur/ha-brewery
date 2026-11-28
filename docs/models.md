# Модели ha-brewery

Из корня репозитория выполните `python3 scripts/model_diagrams.py`. Каждая схема показана отдельно. Ромб обозначает вложенное значение, треугольник — общий тип или вариант. У поля со знаком ? значение можно опустить. Для вариантов обязательность полей читается вместе с общим типом. Массивы обозначены [], словари — map of. Типы BeerJSON показаны по имени. Ограничения значений и междокументные ссылки по ID описаны в исходных контрактах.

## Связи основных документов

Стрелки обозначают предметные ссылки по ID и версии. Версия процесса закрепляется при старте варки.

```mermaid
classDiagram
    direction TB
    Batch *-- "1" Brew : brew
    Brew --> "1" RecipeRecord : recipe_record_id
    Brew --> "0..1" Process : process_version
```

[Все схемы на одной диаграмме](models-all.md).

## [batch.json](../custom_components/brewery/schemas/batch.json)

```mermaid
classDiagram
    direction TB
    class Batch {
        schema_version : 1
        id : string
    }
    class BatchClarifications {
        use_prechiller? : boolean
    }
    class BatchPackagings {
        id : string
        planned_at : date-time
        started_at? : date-time
    }
    class BatchPackagingsScope {
        transfer_ids : string[]
    }
    class BatchCarbonations {
        id : string
        method : priming or forced
        started_at? : date-time
        ended_at? : date-time
    }
    class Scope {
        transfer_ids? : string[]
        packaging_ids? : string[]
    }
    class BatchConditioning {
        id : string
        started_at : date-time
        ended_at? : date-time
    }
    class BatchLabelings {
        id : string
        occurred_at : date-time
        photos? : string[]
    }
    class BatchTastings {
        id : string
        occurred_at : date-time
        questionnaire : string
        answers : map of string or number or boolean
        photos? : string[]
    }
    class BatchWaterPlan {
        mash_water_volume? : VolumeType
        sparge_water_volume? : VolumeType
        sparge_water_reserve_volume? : VolumeType
    }
    class BatchWaterPlanSaltAdditionsValue {
        mash? : MassType
        sparge? : MassType
    }
    Batch *-- "1" Brew : brew
    Batch *-- "0..1" BatchClarifications : clarifications
    BatchPackagings *-- "0..1" BatchPackagingsScope : scope
    Batch *-- "0..*" BatchPackagings : packagings
    BatchCarbonations *-- "0..1" Scope : scope
    Batch *-- "0..*" BatchCarbonations : carbonations
    BatchConditioning *-- "0..1" Scope : scope
    Batch *-- "0..*" BatchConditioning : conditioning
    BatchLabelings *-- "0..1" Scope : scope
    Batch *-- "0..*" BatchLabelings : labelings
    BatchTastings *-- "0..1" Scope : scope
    Batch *-- "0..*" BatchTastings : tastings
    BatchWaterPlan *-- "0..*" BatchWaterPlanSaltAdditionsValue : salt_additions by key
    Batch *-- "0..1" BatchWaterPlan : water_plan
```

## [bjcp.json](../custom_components/brewery/schemas/bjcp.json)

```mermaid
classDiagram
    direction TB
    class Bjcp {
        guide : string
        edition : integer
        source_url : uri
        copyright : string
    }
    class BjcpCategories {
        code : string
        name : string
    }
    class BjcpCategoriesStyles {
        code : StyleCode
        name : string
    }
    class BjcpCategoriesStylesRanges {
        og? : GravityRange
        fg? : GravityRange
        srm? : ColorInterval or map of ColorInterval
        abv? : Interval or map of Interval
    }
    class Interval {
        min : number
        max : number
    }
    class ColorInterval {
        min : number
        max : number
        varies_by_fruit? : boolean
    }
    class StyleCode {
        value : string
    }
    class GravityRange {
        value : Interval or map of Interval
    }
    BjcpCategoriesStylesRanges *-- "0..1" Interval : ibu
    BjcpCategoriesStyles *-- "1" BjcpCategoriesStylesRanges : ranges
    BjcpCategories *-- "0..*" BjcpCategoriesStyles : styles
    Bjcp *-- "0..*" BjcpCategories : categories
```

## [brew.json](../custom_components/brewery/schemas/brew.json)

```mermaid
classDiagram
    direction TB
    class Brew {
        schema_version : 1
        id : string
        recipe_record_id : string
        recipe_revision? : integer
        process_version? : string
        planned_at : date-time
        started_at? : date-time
    }
    class Transition {
        type : transition
        to : Name
    }
    class JournalEntry {
        id : string
        stage : Name
        occurred_at : date-time
        text? : string
    }
    class Measurement {
        type : measurement
        metric : volume or density or ph
        value : variant
    }
    class MeasurementVariant1 {
        metric : volume
        value : VolumeType
        checkpoint : start or end
    }
    class MeasurementVariant2 {
        metric : density
        value : GravityType
        instrument : string
        temperature : TemperatureType
    }
    class MeasurementVariant3 {
        metric : ph
        value : AcidityType
    }
    class IngredientAdded {
        type : ingredient_added
        ingredient_kind : variant
        ingredient : string
        amount : variant
        recipe_item_pointer? : string
    }
    class IngredientAddedVariant1 {
        ingredient_kind : hop or malt or salt
        amount : MassType
    }
    class IngredientAddedVariant2 {
        ingredient_kind : acid
        ingredient : citric_acid
        amount : MassType
    }
    class IngredientAddedVariant3 {
        ingredient_kind : acid
        ingredient : lactic_acid_80_percent
        amount : VolumeType
    }
    class SpargeWaterAdded {
        type : sparge_water_added
        volume : VolumeType
    }
    class Transfer {
        type : transfer
        volume : VolumeType
        fermentation_device_id? : string
    }
    class Note {
        type : note
    }
    JournalEntry <|-- Transition
    JournalEntry <|-- Measurement
    Measurement <|-- MeasurementVariant1
    Measurement <|-- MeasurementVariant2
    Measurement <|-- MeasurementVariant3
    JournalEntry <|-- IngredientAdded
    IngredientAdded <|-- IngredientAddedVariant1
    IngredientAdded <|-- IngredientAddedVariant2
    IngredientAdded <|-- IngredientAddedVariant3
    JournalEntry <|-- SpargeWaterAdded
    JournalEntry <|-- Transfer
    JournalEntry <|-- Note
    Brew *-- "0..*" JournalEntry : journal
```

## [ions.json](../custom_components/brewery/schemas/ions.json)

```mermaid
classDiagram
    direction TB
    class Ions {
        calcium? : number
        magnesium? : number
        sodium? : number
        chloride? : number
        sulfate? : number
        bicarbonate? : number
    }
```

## [name.json](../custom_components/brewery/schemas/name.json)

```mermaid
classDiagram
    direction TB
    class Name {
        value : string
    }
```

## [process.json](../custom_components/brewery/schemas/process.json)

```mermaid
classDiagram
    direction TB
    class Process {
        version : string
        initial_stage : Name
    }
    class ProcessStages {
        name : Name
        title : string
    }
    class ProcessStagesActions {
        name : Name
        title : string
        type : Name
        target? : Name
        portion? : VolumeType
    }
    class ProcessStagesActionsParameters
    class ProcessStagesTransitions {
        action : Name
        title : string
        to : Name
    }
    ProcessStagesActions *-- "0..1" ProcessStagesActionsParameters : parameters
    ProcessStages *-- "0..*" ProcessStagesActions : actions
    ProcessStages *-- "0..*" ProcessStagesTransitions : transitions
    Process *-- "0..*" ProcessStages : stages
```

## [recipe_record.json](../custom_components/brewery/schemas/recipe_record.json)

```mermaid
classDiagram
    direction TB
    class RecipeRecord {
        schema_version : 1
        id : string
    }
    class Content {
        recipe : RecipeType
    }
    class ContentTargetIons {
        unit : ConcentrationUnitType
    }
    class RecipeRecordRevisions {
        revision : integer
    }
    ContentTargetIons *-- "1" Ions : values
    Content *-- "0..1" ContentTargetIons : target_ions
    RecipeRecord *-- "1" Content : draft
    RecipeRecordRevisions *-- "1" Content : content
    RecipeRecord *-- "0..*" RecipeRecordRevisions : revisions
```

## [salts.json](../custom_components/brewery/schemas/salts.json)

```mermaid
classDiagram
    direction TB
    class Salts
    class SaltsSalts {
        name : Name
        title : string
        description? : string
        base_salt_name : Name
        ions : SaltsSaltsIons1 or null
    }
    class SaltsSaltsIons1 {
        unit : mg/g
    }
    SaltsSaltsIons1 *-- "1" Ions : values
    Salts *-- "0..*" SaltsSalts : salts
```

## [water_profiles.json](../custom_components/brewery/schemas/water_profiles.json)

```mermaid
classDiagram
    direction TB
    class WaterProfiles {
        bjcp_edition : integer
    }
    class WaterProfilesProfiles {
        name : Name
        title : string
        description? : string
        source_url : uri
        bjcp_styles : StyleCode[]
    }
    class WaterProfilesProfilesIons {
        unit : ConcentrationUnitType
    }
    WaterProfilesProfilesIons *-- "1" Ions : values
    WaterProfilesProfiles *-- "1" WaterProfilesProfilesIons : ions
    WaterProfiles *-- "0..*" WaterProfilesProfiles : profiles
```
