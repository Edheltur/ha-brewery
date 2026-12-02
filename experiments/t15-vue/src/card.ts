import { createApp, h, ref } from 'vue'
import type { App } from 'vue'
import Card from './Card.vue'
import styles from './card.css?inline'
import { profiles } from './profiles'

interface Config {
  type: string
  selected_id?: string
  show_fixture?: boolean
}

interface Hass {
  states: Record<string, unknown>
}

export class BreweryVuePoc extends HTMLElement {
  #mount = document.createElement('div')
  #app?: App
  #selectedId = ref(profiles[0].id)
  #showFixture = ref(false)
  #hass?: Hass

  constructor() {
    super()
    const style = document.createElement('style')
    style.textContent = styles
    this.attachShadow({ mode: 'open' }).append(style, this.#mount)
  }

  set hass(value: Hass) {
    this.#hass = value
  }

  get hass(): Hass | undefined {
    return this.#hass
  }

  set selectedId(id: string) {
    if (profiles.some((profile) => profile.id === id)) this.#selectedId.value = id
  }

  setConfig(config: Config) {
    const id = config.selected_id ?? profiles[0].id
    if (!profiles.some((profile) => profile.id === id)) {
      throw new Error(`Неизвестный профиль воды: ${id}`)
    }
    this.selectedId = id
    this.#showFixture.value = config.show_fixture ?? false
  }

  getCardSize() {
    return 2
  }

  connectedCallback() {
    this.#app = createApp({
      render: () => h(Card, {
        profiles,
        selectedId: this.#selectedId.value,
        select: this.#select,
        showFixture: this.#showFixture.value,
      }),
    })
    this.#app.mount(this.#mount)
  }

  disconnectedCallback() {
    this.#app?.unmount()
    this.#app = undefined
  }

  #select = (id: string) => {
    this.selectedId = id
  }
}

customElements.define('brewery-vue-poc', BreweryVuePoc)
