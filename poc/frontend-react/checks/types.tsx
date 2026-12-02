import type { ComponentProps } from "react";
import { profiles } from "../src/profiles";
import { ProfileOption, ProfileSelect } from "../src/view";

const profile = profiles[0];
const props: ComponentProps<"ha-select"> = {
  label: "Профиль воды",
  options: [{ value: profile.id, label: profile.title }],
  value: profile.id,
  onselected: (event) => { String(event.detail.value); },
};

// @ts-expect-error options accepts an array, even though React can forward other values
<ha-select {...props} options="pale_malty" />;
// @ts-expect-error value is a string or number, not an object
<ha-select {...props} value={profile} />;
// @ts-expect-error the event is a CustomEvent, not a React change event
<ha-select {...props} onselected={(event: React.ChangeEvent) => event.preventDefault()} />;
// @ts-expect-error the custom event detail has a value, not an id
<ha-select {...props} onselected={(event) => String(event.detail.id)} />;
// @ts-expect-error misspelled custom event
<ha-select {...props} onSelected={props.onselected} />;
// @ts-expect-error misspelled property
<ha-select {...props} optoins={props.options} />;
// @ts-expect-error misspelled tag
<ha-selct {...props} />;
// @ts-expect-error misspelled profile field
<ProfileOption profile={{ ...profile, matchStyle: true }} />;
// @ts-expect-error the option component needs a WaterProfile
<ProfileOption profile={profile.id} />;
// @ts-expect-error the callback receives a profile ID
<ProfileSelect options={[]} selected={profile} onSelect={(id: number) => String(id)} />;
