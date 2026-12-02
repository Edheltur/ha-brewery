import type {} from "../src/elements";
import { html } from "lit";
import { profiles } from "../src/profiles";

const wrongEvent = (event: CustomEvent<{ value: boolean }>) => event.detail.value;
const wrongCallback = "selectProfile";

export const diagnostics = html`
  <ha-select .value=${true}></ha-select>
  <ha-select .options=${profiles}></ha-select>
  <ha-select @selected=${wrongEvent}></ha-select>
  <ha-select @selected=${wrongCallback}></ha-select>
  <ha-select .valeu=${profiles[0].id}></ha-select>
  <ha-selcet></ha-selcet>
  <p>${profiles[0].nmae}</p>
  <brewery-poc-profile-option .profile=${profiles[0].id} .profiles=${profiles[0]}>
  </brewery-poc-profile-option>
`;
