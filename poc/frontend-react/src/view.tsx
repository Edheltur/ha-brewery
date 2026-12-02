import { LateProfile } from "./late-profile";
import { profileLabel, type WaterProfile } from "./profiles";

export function ProfileOption({ profile }: { profile: WaterProfile }) {
  return <span>{profileLabel(profile)}</span>;
}

export function ProfileSelect({
  options,
  selected,
  onSelect,
}: {
  options: { value: string; label: string }[];
  selected: WaterProfile;
  onSelect: (id: string) => void;
}) {
  return (
    <ha-select
      label="Профиль воды"
      options={options}
      value={selected.id}
      onselected={(event) => {
        const { value } = event.detail;
        if (typeof value === "string") onSelect(value);
      }}
    />
  );
}

export function ProfileView({
  profiles,
  options,
  selected,
  onSelect,
  lateFixture,
}: {
  profiles: readonly WaterProfile[];
  options: { value: string; label: string }[];
  selected: WaterProfile;
  onSelect: (id: string) => void;
  lateFixture: boolean;
}) {
  return (
    <ha-card>
      <section>
        <ProfileSelect options={options} selected={selected} onSelect={onSelect} />
        <p>Выбрано: <ProfileOption profile={selected} /></p>
        {lateFixture && <LateProfile profiles={profiles} selected={selected} />}
      </section>
    </ha-card>
  );
}
