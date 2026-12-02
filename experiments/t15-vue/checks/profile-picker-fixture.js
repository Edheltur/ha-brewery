export function defineProfilePickerFixture() {
  customElements.define('brewery-profile-picker-fixture', class extends HTMLElement {
    #selection = document.createElement('output')
    #value
    #profiles

    constructor() {
      super()
      this.attachShadow({ mode: 'open' }).append(this.#selection, document.createElement('slot'))
    }

    connectedCallback() {
      // Replay property writes made before customElements.define().
      for (const key of ['profiles', 'value']) {
        if (Object.hasOwn(this, key)) {
          const value = this[key]
          delete this[key]
          this[key] = value
        }
      }
    }

    get profiles() {
      return this.#profiles
    }

    set profiles(profiles) {
      this.#profiles = profiles
    }

    get value() {
      return this.#value
    }

    set value(profile) {
      this.#value = profile
      this.#selection.textContent = profile.title
    }
  })
}
