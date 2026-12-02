export class ProfileFixture extends HTMLElement {
  profiles;

  set selected(profile) {
    this.profile = profile;
    this.textContent = profile.title;
  }

  get selected() {
    return this.profile;
  }
}
